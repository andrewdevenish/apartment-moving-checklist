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
│   ├── firebase.js     # Firebase SDK imports and project initialization
│   └── workspaces.js   # Shared-list merging and invitation URL helpers
├── firestore.rules     # Access rules for private and shared planner data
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
  cloud-coordination section near the top of `js/app.js`.
- **Change shared-list merging or invite URL helpers:** edit `js/workspaces.js`.
- **Change Firestore permissions:** edit `firestore.rules`, then publish the same
  rules in the Firebase Console. Keep private checklist access restricted to its owner.
- **Change layout, colours, or mobile/print presentation:** edit
  `css/styles.css`.
- **Change page structure or element IDs:** edit `index.html`. Keep IDs
  referenced by `app.js` in sync with the markup.

## How the files work together

`index.html` loads `css/styles.css` and starts `js/app.js` as a browser ES module.
The app imports small helpers from the feature modules. There is no build step or
package manager: GitHub Pages can serve these files directly.

The existing private checklist path remains unchanged:
`users/{userId}/checklist/current`, with its existing `items`, `updatedAt`,
and `schemaVersion` fields. Shared checklists live separately at
`workspaces/{workspaceId}/checklist/current`; membership and invitation records
are stored in workspace subcollections. Creating a shared planner copies the private
list into the new path and does not move or overwrite the original.

## Development notes

- Serve the folder through a local web server when testing. Browser ES modules
  generally should not be opened directly using a `file://` URL.
- Vercel preview hosts are treated as local-only sandboxes by the app.
- Be careful when testing sign-in or cloud writes: the production Firebase
  project is separate from the static GitHub Pages files.
- Export a JSON backup before substantial checklist or synchronization changes.


## Shared planners and invitations

The app supports a private planner for each account and separate shared workspaces.
Creating a shared planner copies the currently open checklist into a new workspace;
it does not move or overwrite the private checklist. Workspace members sign in with
their own Firebase Authentication account. The workspace owner creates a single-use
invitation link that expires after seven days and can be revoked or replaced.

Shared checklist writes use Firestore transactions. Concurrent changes to different
items or different fields on the same item are merged. When both people change the
same field, the transaction that commits last wins. Reordering is preserved when
only one person reorders during the same edit window; simultaneous reorders use the
local transaction's order. Invitation links are generated with a cryptographically
random token and are single-use. The app sets a seven-day expiry; Firestore rules
also check that the invitation is still active when it is accepted.

### Firebase Console setup (required once)

1. Open the Firebase project apartment-moving-checklist.
2. In Authentication → Sign-in method, enable Google and save. Keep Email/Password
   enabled if you want that option too. If your existing planner account uses
   email/password and you want Google to open that exact same account, sign in with
   the password first and click Link Google account once to link the provider.
3. In Authentication → Settings → Authorized domains, make sure
   andrewdevenish.github.io is listed. Add it if it is missing.
4. Open Firestore Database → Rules.
5. Replace the current rules with the complete contents of firestore.rules in this
   repository, then click Publish. These rules preserve the existing private checklist
   path and add member-only workspace access plus expiring, single-use invitations.
6. Do not use a permissive test rule such as allowing every user to read and write.

### First use

1. Sign in to the live site with the account that already owns your private checklist.
2. Choose Create shared planner and give it a name. The app copies your current private
   checklist into the new shared planner.
3. In the shared planner, choose Create invitation link and send the copied link to
   your roommate.
4. Your roommate opens the link, signs in with Google or email/password, and the
   invitation is accepted automatically.
5. Both people can switch between their private planner and the shared planner.
   Only the workspace owner can create or revoke invitations.

Anyone who obtains an active invitation link can use it, so send it privately.
Each link is single-use, expires after seven days, and can be revoked by its owner.
Keep exporting JSON backups before major changes.
