# SPRINT Opportunity Directory

A static, accessible directory of Brown University experiential learning
opportunities.

## Architecture

- Google Sheets is the editorial source for opportunities, programs, and
  cycle-specific site settings.
- GitHub Actions imports and validates the public read-only sheet.
- GitHub Pages hosts the generated static application.
- Search and filtering run entirely in the user's browser.
- Opportunity order follows the source spreadsheet row order.
- Filter options come from published opportunities and are listed
  alphabetically.
- A program whose `Display in Filter` column is `No` keeps its cards but is
  left out of the Program filter. Use this for a program advertised with a
  single card. A blank cell counts as `Yes`.
- To announce a new cycle before it opens, set `coming_soon_message` on the
  Settings tab (for example, "Summer 2027 opportunities will be available
  Tuesday, December 8th"). The site then shows only that message, with no
  opportunities, search, or filters, and the opportunities are left out of
  the published data. Clear the value to open the directory.
- Filters applied in the spreadsheet do not affect the site. Use the
  `Published` column to control which opportunities appear.

## Local development

Requires Node.js 22 or later.

```bash
npm install
npm run import
npm test
npm run build
npm run serve
```

Then open:

<http://localhost:8000>

`npm run serve` serves the repository root for development. The production
build is written to `dist/`.

## Publishing

The site publishes:

- When a change is pushed to `main`
- Approximately every ten minutes
- When a maintainer manually runs the `Publish SPRINT directory` workflow

GitHub scheduled workflows may run later than their exact scheduled time.

## Staging preview

Each publish also builds a preview at `/staging/` on the same site from the
spreadsheet's staging tabs, so changes can be checked before they go live.
Each live tab has a staging counterpart:

| Live site | Staging preview |
| --- | --- |
| Opportunities | Staging |
| Programs | Staging Programs |
| Settings | Staging Settings |

To publish a previewed change, copy it from the staging tab to its live tab.

- The preview has a "Staging preview" banner, a `[Staging]` tab title, and
  asks search engines not to index it.
- Staging problems never block the live site. If a staging tab fails
  validation, the staging page lists the errors instead.

To build the preview locally:

```bash
npm run import:staging
npm run build
npm run serve:dist
```

Then open <http://localhost:8000/staging/>.

## Data validation

Publication is blocked when required data is invalid. A failed build does not
replace the currently published site.

Validation output is available in:

- The GitHub Actions run summary
- `data/publication-report.md` during local imports

## Analytics

Analytics are not enabled. Opportunity and program links include stable event
metadata and dispatch a `sprint:analytics` browser event so Brown-approved
analytics can be added later without redesigning the cards.
