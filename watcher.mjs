import { chromium } from 'playwright-core';
import { execFile } from 'node:child_process';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import path from 'node:path';

const ROOT = process.cwd();
const CONFIG_PATH = path.join(ROOT, 'config.json');
const PROFILE_PATH = path.join(ROOT, '.bms-profile');
const DIAGNOSTICS_PATH = path.join(ROOT, 'diagnostics');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const timestamp = () => new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-');
const log = (message) => console.log(`[${new Date().toLocaleTimeString()}] ${message}`);

async function loadConfig() {
  let raw;
  try {
    raw = await readFile(CONFIG_PATH, 'utf8');
  } catch {
    throw new Error('Missing config.json. Copy config.example.json to config.json and add your BookMyShow link.');
  }

  const config = JSON.parse(raw);
  if (!/^https?:\/\//.test(config.url ?? '')) throw new Error('config.json needs a valid http(s) URL.');
  if (!/^[A-Za-z]+$/.test(config.row ?? '')) throw new Error('config.row must be a row label such as "J".');

  const minimumSeat = Number(config.minimumSeat ?? 10);
  const maximumSeat = Number(config.maximumSeat ?? 22);
  const seatCount = Number(config.seatCount ?? 2);
  const checkIntervalSeconds = Number(config.checkIntervalSeconds ?? 60);
  const runForHours = Number(config.runForHours ?? 5);

  if (!Number.isInteger(minimumSeat) || minimumSeat < 1) throw new Error('config.minimumSeat must be a positive integer.');
  if (!Number.isInteger(maximumSeat) || maximumSeat < minimumSeat) throw new Error('config.maximumSeat must be an integer >= minimumSeat.');
  if (!Number.isInteger(seatCount) || seatCount < 1) throw new Error('config.seatCount must be a positive integer.');
  if (!Number.isFinite(checkIntervalSeconds) || checkIntervalSeconds <= 0) throw new Error('config.checkIntervalSeconds must be > 0.');
  if (!Number.isFinite(runForHours) || runForHours <= 0) throw new Error('config.runForHours must be > 0.');

  return {
    url: config.url,
    row: config.row.toUpperCase(),
    minimumSeat,
    maximumSeat,
    seatCount,
    checkIntervalSeconds,
    runForHours,
  };
}

async function findBrowser() {
  const candidates = [
    process.env.BMS_BROWSER_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ].filter(Boolean);

  for (const candidate of candidates) {
    try {
      await access(candidate);
      return candidate;
    } catch {}
  }
  throw new Error('Chrome or Edge was not found. Set BMS_BROWSER_PATH to the browser executable.');
}

async function saveDiagnostics(page, reason) {
  try {
    await mkdir(DIAGNOSTICS_PATH, { recursive: true });
    const prefix = path.join(DIAGNOSTICS_PATH, `${timestamp()}-${reason}`);
    await page.screenshot({ path: `${prefix}.png`, fullPage: true }).catch(() => {});
    const html = await page.content().catch(() => null);
    if (html !== null) await writeFile(`${prefix}.html`, html, 'utf8').catch(() => {});
    log(`Saved diagnostics: ${prefix}.png`);
  } catch {}
}

async function prepareSeatMap(page, config) {
  const quantity = page.locator(`#quantity-${config.seatCount}`);
  const selectSeats = page.getByRole('button', { name: /^Select Seats$/i });
  const accessibility = page.getByRole('button', { name: /accessibility seat selection/i });
  const quantitySelect = page.locator('#quantity-select');
  const soldOut = page.getByText(/seats are sold out/i);

  await selectSeats.or(accessibility).or(quantitySelect).or(soldOut).first()
    .waitFor({ state: 'visible', timeout: 8000 })
    .catch(() => {});

  if (
    await soldOut.isVisible().catch(() => false)
    && !(await selectSeats.isVisible().catch(() => false))
    && !(await quantitySelect.isVisible().catch(() => false))
  ) {
    return false;
  }

  if (await selectSeats.isVisible().catch(() => false)) {
    if (await quantity.isVisible().catch(() => false)) {
      await quantity.click({ force: true, timeout: 3000 }).catch(() => {});
    }
    await selectSeats.click({ timeout: 3000 });
    await accessibility.or(quantitySelect).first().waitFor({ state: 'visible', timeout: 4000 }).catch(() => {});
    log(`Selected ticket count: ${config.seatCount}.`);
  }

  // BookMyShow draws its normal map on a canvas. Accessibility mode exposes
  // the same seats as semantic buttons, which makes row/status checks reliable.
  if (await accessibility.isVisible().catch(() => false)) {
    await accessibility.click({ timeout: 3000 });
    await quantitySelect.waitFor({ state: 'visible', timeout: 4000 }).catch(() => {});
    log('Enabled accessible seat selection.');
  }

  const categorySelect = page.locator('#category-select');
  const rowSelect = page.locator('#row-select');
  if (await quantitySelect.isVisible().catch(() => false)) {
    const hasQuantity = await quantitySelect.locator(`option[value="${config.seatCount}"]`).count() > 0;
    if (!hasQuantity) {
      log(`Ticket quantity ${config.seatCount} is not offered in accessibility mode right now.`);
      return false;
    }

    await quantitySelect.selectOption(String(config.seatCount), { timeout: 3000 });

    const suffix = `-${config.row}`.toUpperCase();
    const rowOption = await page.waitForFunction(
      (targetSuffix) => {
        const select = document.querySelector('#row-select');
        if (!select) return null;
        const option = [...select.options].find((item) => item.value.toUpperCase().endsWith(targetSuffix));
        return option ? { value: option.value, label: option.textContent.trim() } : null;
      },
      suffix,
      { timeout: 1200 },
    ).then((handle) => handle.jsonValue()).catch(() => null);
    if (!rowOption) return false;

    const categoryName = rowOption.label.replace(new RegExp(`\\s+Row\\s+${config.row}$`, 'i'), '').trim();
    const categoryValue = await categorySelect.locator('option').evaluateAll((options, name) => {
      const upper = name.toUpperCase();
      const stripPrice = (text) => text.trim().replace(/\s*-\s*[^-]+$/, '').trim().toUpperCase();
      const exact = options.find((item) => item.value && stripPrice(item.textContent) === upper);
      if (exact) return exact.value;
      const prefixed = options.find((item) => item.value && item.textContent.trim().toUpperCase().startsWith(`${upper} -`));
      if (prefixed) return prefixed.value;
      return options.find((item) => item.value && item.textContent.trim().toUpperCase().startsWith(upper))?.value ?? null;
    }, categoryName);
    if (!categoryValue) return false;

    await categorySelect.selectOption(categoryValue, { timeout: 3000 });
    await page.waitForFunction(
      (targetValue) => {
        const select = document.querySelector('#row-select');
        return Boolean(select && !select.disabled && [...select.options].some((item) => item.value === targetValue));
      },
      rowOption.value,
      { timeout: 2500 },
    ).catch(() => {});

    await rowSelect.selectOption(rowOption.value, { timeout: 3000 });
    await page.locator('table[role="grid"] button, [aria-label*="seat" i]').first()
      .waitFor({ state: 'visible', timeout: 2500 })
      .catch(() => {});
    log(`Accessibility filters set to ${config.seatCount} ticket(s), ${categoryName}, Row ${config.row}.`);
  }

  return true;
}

async function discoverSeats(page, config) {
  return page.evaluate(({ row, minimumSeat, maximumSeat }) => {
    const visible = (element) => {
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return rect.width > 0
        && rect.height > 0
        && style.visibility !== 'hidden'
        && style.visibility !== 'collapse'
        && style.display !== 'none';
    };
    const unavailable = (element) => {
      const cls = typeof element.className === 'string' ? element.className : (element.getAttribute('class') ?? '');
      const signature = [
        cls,
        element.getAttribute('aria-disabled'),
        element.getAttribute('aria-label'),
        element.getAttribute('data-status'),
        element.getAttribute('title'),
        element.textContent,
      ].join(' ').toLowerCase();
      return element.matches(':disabled, [disabled]')
        || element.getAttribute('aria-pressed') === 'true'
        || /booked|sold|unavailable|blocked|disabled|occupied|selected/.test(signature);
    };
    const seatNumber = (element) => {
      const values = [
        element.getAttribute('data-seat-number'), element.getAttribute('data-seat-no'),
        element.getAttribute('data-seat'), element.getAttribute('aria-label'),
        element.getAttribute('title'), element.textContent,
      ].filter(Boolean).map((value) => value.trim());

      for (const value of values) {
        const accessibleSeat = value.match(new RegExp(`\\bseat\\s*0*(\\d{1,3})\\s+in\\s+row\\s+${row}\\b`, 'i'));
        if (accessibleSeat) return Number(accessibleSeat[1]);
        const rowAndNumber = value.match(new RegExp(`(?:^|[^a-zA-Z0-9])(?:row\\s*)?${row}[^0-9₹$]{0,6}(\\d{1,3})(?!\\d)`, 'i'));
        if (rowAndNumber) return Number(rowAndNumber[1]);
        if (/^\d{1,3}$/.test(value)) return Number(value);
      }
      return null;
    };

    const selectors = [
      'button[class*="seat" i]', 'a[class*="seat" i]',
      '[data-seat-number]', '[data-seat-no]', '[data-seat]',
      '[aria-label*="seat" i]', '[title*="seat" i]',
      'li[class*="seat" i]',
    ];
    const elements = [...new Set(selectors.flatMap((selector) => [...document.querySelectorAll(selector)]))];
    const found = [];

    for (const element of elements) {
      const number = seatNumber(element);
      if (number === null || number < minimumSeat || number > maximumSeat || !visible(element)) continue;

      const rowAttr = element.closest('[data-row]')?.getAttribute('data-row')?.trim().toUpperCase();
      const ownText = `${element.getAttribute('aria-label') ?? ''} ${element.getAttribute('title') ?? ''}`;
      const trText = element.closest('tr')?.textContent ?? '';
      const context = `${ownText} ${trText}`;
      const explicitRow = rowAttr
        || context.match(/\brow\s+([A-Z]{1,3})\b/i)?.[1]?.toUpperCase()
        || ownText.match(/\b([A-Z]{1,3})\d{1,3}\b/i)?.[1]?.toUpperCase();
      if (explicitRow && explicitRow !== row) continue;
      if (unavailable(element)) continue;

      if (!element.dataset.bmsWatcherId) {
        element.dataset.bmsWatcherId = crypto.randomUUID?.() ?? `bms-${Math.random().toString(36).slice(2)}-${Date.now()}`;
      }
      found.push({ number, id: element.dataset.bmsWatcherId });
    }
    return found;
  }, config);
}

function chooseConsecutive(seats, count) {
  if (!Number.isInteger(count) || count < 1 || seats.length < count) return null;
  const byNumber = new Map();
  for (const seat of seats) {
    if (!byNumber.has(seat.number)) byNumber.set(seat.number, seat);
  }
  const unique = [...byNumber.values()].sort((a, b) => a.number - b.number);
  for (let index = 0; index <= unique.length - count; index += 1) {
    const group = unique.slice(index, index + count);
    if (group.every((seat, offset) => seat.number === group[0].number + offset)) return group;
  }
  return null;
}

async function advanceToCheckout(page) {
  const startUrl = page.url();
  const acceptTermsIfShown = async () => {
    const termsText = page.getByText(/^Terms\s*&\s*Conditions$/i);
    const modal = page.locator('#bottomSheet-model-close').filter({ has: termsText });
    const outcome = await Promise.race([
      modal.waitFor({ state: 'visible', timeout: 4000 }).then(() => 'terms').catch(() => 'timeout'),
      page.waitForURL((url) => url.href !== startUrl, { timeout: 4000 }).then(() => 'navigated').catch(() => 'timeout'),
    ]);
    if (outcome !== 'terms') return outcome === 'navigated';

    const accept = modal.getByRole('button', { name: /^Accept$/i });
    await accept.click({ timeout: 3000 });
    await modal.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {});
    log('Accepted the cinema Terms & Conditions.');
    return true;
  };

  const finishAfterPayClick = async (payButton) => {
    const progressed = await acceptTermsIfShown();
    if (progressed) {
      await page.waitForLoadState('domcontentloaded', { timeout: 10_000 }).catch(() => {});
      return true;
    }
    const navigated = page.url() !== startUrl;
    const payGone = !(await payButton.isVisible().catch(() => false));
    return navigated || payGone;
  };

  const accessibilityPay = page
    .getByRole('group', { name: /proceed to pay for selected seats/i })
    .getByRole('button', { name: /pay/i });
  if (await accessibilityPay.isVisible().catch(() => false) && await accessibilityPay.isEnabled().catch(() => false)) {
    await accessibilityPay.click({ timeout: 3000 });
    return finishAfterPayClick(accessibilityPay);
  }

  const candidates = page.getByRole('button', { name: /^(pay|proceed|continue|checkout)/i });
  const count = await candidates.count();
  for (let i = 0; i < count; i += 1) {
    const candidate = candidates.nth(i);
    if (await candidate.isVisible().catch(() => false) && await candidate.isEnabled().catch(() => false)) {
      const clicked = await candidate.click({ timeout: 3000 }).then(() => true).catch(() => false);
      if (!clicked) continue;
      return finishAfterPayClick(candidate);
    }
  }
  return false;
}

function chime() {
  let beeping = false;
  const ring = () => {
    process.stdout.write('\x07');
    if (process.platform === 'win32' && !beeping) {
      beeping = true;
      execFile('powershell.exe', ['-NoProfile', '-Command', '[console]::beep(1200,700)'], { windowsHide: true }, () => {
        beeping = false;
      });
    }
  };
  ring();
  const interval = setInterval(ring, 1800);
  return () => clearInterval(interval);
}

async function main() {
  const config = await loadConfig();
  const executablePath = await findBrowser();
  const context = await chromium.launchPersistentContext(PROFILE_PATH, {
    executablePath,
    headless: false,
    viewport: null,
    args: ['--start-maximized', '--disable-blink-features=AutomationControlled'],
  });
  const initialPage = context.pages()[0] ?? await context.newPage();
  await initialPage.goto(config.url, { waitUntil: 'domcontentloaded', timeout: 45_000 });

  const rl = createInterface({ input, output });
  console.log('\nLog in if needed and navigate to the intended show\'s seat-selection page.');
  await rl.question('When the seat map is visible, press Enter to start monitoring... ');
  rl.close();

  const openPages = context.pages().filter((p) => !p.isClosed());
  const page = openPages.find((p) => /seat-layout/i.test(p.url())) ?? openPages.at(-1) ?? initialPage;
  const monitoredUrl = page.url();
  const deadline = Date.now() + config.runForHours * 60 * 60 * 1000;
  let attempts = 0;
  log(`Watching Row ${config.row}, seats ${config.minimumSeat}-${config.maximumSeat}, at ${monitoredUrl}`);

  while (Date.now() < deadline) {
    if (page.isClosed()) {
      log('Browser tab was closed. Stopping watcher.');
      break;
    }

    attempts += 1;
    try {
      if (attempts > 1) {
        if (page.url() !== monitoredUrl) {
          await page.goto(monitoredUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 });
        } else {
          await page.reload({ waitUntil: 'domcontentloaded', timeout: 30_000 });
        }
      }

      const ready = await prepareSeatMap(page, config);
      const seats = ready ? await discoverSeats(page, config) : [];
      const chosen = chooseConsecutive(seats, config.seatCount);

      if (chosen) {
        log(`Found seats ${config.row}${chosen.map((seat) => seat.number).join(`, ${config.row}`)}. Selecting them now.`);
        for (const seat of chosen) {
          await page.locator(`[data-bms-watcher-id="${seat.id}"]`).click({ timeout: 3000 });
        }
        await page.waitForFunction(
          () => [...document.querySelectorAll('button')].some((b) => {
            const label = `${b.textContent ?? ''} ${b.getAttribute('aria-label') ?? ''}`.trim();
            return /^(pay|proceed|continue|checkout)/i.test(label) && !b.disabled && b.getAttribute('aria-disabled') !== 'true';
          }),
          { timeout: 1500 },
        ).catch(() => {});
        const advanced = await advanceToCheckout(page);
        chime();
        log(advanced ? 'Reached checkout/payment. Complete the booking in the browser.' : 'Seats selected. Continue in the browser.');
        await saveDiagnostics(page, 'success');
        return;
      }

      const targetDescription = config.seatCount === 1 ? 'matching seat' : 'matching consecutive pair';
      log(`Check ${attempts}: no ${targetDescription} (${seats.length} candidate seat(s) visible).`);
      if (attempts === 1 && seats.length === 0) await saveDiagnostics(page, 'no-seats-detected');
    } catch (error) {
      log(`Check ${attempts} failed: ${error.message}`);
      await saveDiagnostics(page, 'check-error');
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await sleep(Math.min(config.checkIntervalSeconds * 1000, remaining));
  }

  log(`Stopped after ${config.runForHours} hours without finding a matching pair.`);
  await context.close().catch(() => {});
}

main().catch((error) => {
  console.error(`\nFatal error: ${error.message}`);
  process.exitCode = 1;
});
