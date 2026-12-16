# BookMyShow seat watcher

Local browser automation that watches a BookMyShow seat map, selects two adjacent
available seats in Row J between seat numbers 10 and 22, advances to the checkout
or payment page, and plays a repeating notification sound. It never enters payment
details or confirms a purchase.

## Setup

1. Copy `config.example.json` to `config.json`.
2. Put the exact BookMyShow link in `config.json`.
3. Install dependencies with `pnpm install`.
4. Run with `pnpm start`.
5. In the opened browser, log in and navigate to the seat-selection screen if the
   supplied link does not take you there directly. Return to the terminal and press
   Enter to begin monitoring.

Keep the terminal and browser open. The watcher checks immediately, then every 60
seconds for up to five hours. Press Ctrl+C to stop it.

## Notes

- The same local browser profile is reused from `.bms-profile`, preserving login.
- Do not interact with the page after monitoring starts.
- If BookMyShow changes its markup, the script writes a screenshot and HTML to
  `diagnostics/`. Those files may contain booking/session information; do not share
  the HTML publicly.
- Availability and a temporary seat hold are not guaranteed. Complete payment
  promptly when the chime sounds.

friday - https://in.bookmyshow.com/movies/hyd/seat-layout/ET00526401/ALUC/7996/20261218
thursday - https://in.bookmyshow.com/movies/hyd/seat-layout/ET00526401/ALUC/7710/20261217

https://in.bookmyshow.com/movies/HYD/seat-layout/ET00526336/ALUC/7967/20261217


avengers - thurs - https://in.bookmyshow.com/movies/HYD/seat-layout/ET00526336/ALUC/7967/20261217
