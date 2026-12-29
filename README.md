# Apartment Moving Checklist

A small, static web app for planning an apartment move. The site is published with
GitHub Pages and uses Firebase Authentication and Cloud Firestore for optional
cross-device synchronization.

## Project layout

```text
.
├── index.html          # Page structure and accessible element IDs
├── css/
│   └── styles.css      # Theme, layout, responsive rules, and print styles
├── js/
│   ├── app.js          # Page rendering, UI events, local/cloud coordination
│   ├── checklist.js    # Starter items, statuses, item normalization, local loading
│   ├── grouping.js     # Group labels, group ordering, saved view preferences
│   ├── costs.js        # CAD formatting, totals, and cost-field event handling
│   ├── drag.js         # Same-category pointer and button-based reordering
│   └── firebase.js     # Firebase SDK imports and project initialization
└── assets/             # Logo, header, and background artwork
```

## Where to make a change

- **Add or revise starter checklist tasks:** edit `SEED_ITEMS` in
  `js/checklist.js`. Keep the item fields in the same order and avoid changing
  existing item IDs in a way that could merge separate saved tasks.
- **Change status labels or saved item normalization:** edit `STATUSES` or
  `normalizeItem()` in `js/checklist.js`. A change to the stored item shape
  needs a compatibility plan for existing browser and cloud data.
- **Change group headings or ordering:** edit `js/grouping.js`.
- **Change cost totals or cost editing:** edit `js/costs.js`. Cost inputs
  intentionally update totals while typing and save on blur to avoid losing focus.
- **Change drag behaviour:** edit `js/drag.js`. Keep drag targets restricted to
  the source item's category.
- **Change authentication or Firebase setup:** edit `js/firebase.js` and the
  cloud-coordination section near the top of `js/app.js`. Do not change the
  Firestore path or document format without an explicit migration plan.
- **Change layout, colours, or mobile/print presentation:** edit
  `css/styles.css`.
- **Change page structure or element IDs:** edit `index.html`. Keep IDs
  referenced by `app.js` in sync with the markup.

## How the files work together

`index.html` loads `css/styles.css` and starts `js/app.js` as a browser ES module.
The app imports small helpers from the feature modules. There is no build step or
package manager: GitHub Pages can serve these files directly.

The browser storage key and Firestore document path are intentionally unchanged.
Checklist records continue to be stored at
`users/{userId}/checklist/current`, with the existing `items`, `updatedAt`,
and `schemaVersion` fields. This refactor changes organization, not the data model.

## Development notes

- Serve the folder through a local web server when testing. Browser ES modules
  generally should not be opened directly using a `file://` URL.
- Vercel preview hosts are treated as local-only sandboxes by the app.
- Be careful when testing sign-in or cloud writes: the production Firebase
  project is separate from the static GitHub Pages files.
- Export a JSON backup before substantial checklist or synchronization changes.


## Shared household planner

The app opens with a general-purpose moving checklist for new visitors. Existing saved personal checklists are preserved and are never replaced by the public starter list. The app supports separate personal checklists and optional shared household checklists. A signed-in user can create a household (seeded with a copy of the currently open checklist), generate a seven-day invitation link, and invite another signed-in user. Invitation tokens contain 256 bits of randomness and are stored in the URL fragment.

Shared checklist writes use Firestore transactions and a three-way item/field merge. Concurrent edits to different items or fields are combined. If both people change the same field, the latest server value wins. The personal checklist path remains unchanged. Each user's shared-tab index is stored at `users/{userId}/workspaces/index`; it contains shared checklist IDs and display names only. Household checklist data remains in each household's own checklist document.

### Firestore security rules

Paste the contents of firestore.rules into Firebase Console, under Firestore Database → Rules, and publish. The rules preserve per-user access to existing personal checklists and restrict household documents to signed-in members. Do not replace the rules with public read/write access.

A household invitation expires after seven days and can be redeemed once by one account. Redemption creates the membership and marks the invitation as used in the same Firestore transaction; the security rules require both writes. A person must sign in before joining. The invitation token is private and should only be sent to the intended household member.
