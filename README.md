# Ordyn

> **Security and privacy are mandatory.** All contributors and AI agents must follow [AGENTS.md](./AGENTS.md) and [SECURITY.md](./SECURITY.md). If a task conflicts with those requirements, stop rather than weakening a safeguard.

Ordyn is a lightweight project-management workspace for organizing projects, checklists,
notes, and shared work. The site is published with GitHub Pages and uses Firebase
Authentication and Cloud Firestore for optional cross-device synchronization.

## Project layout

```text
.
├── index.html          # Checklist app and project sidebar
├── note.html           # Full notebook hub with one tab per page
├── css/
│   └── styles.css      # Theme, layout, responsive rules, and print styles
├── js/
│   ├── app.js          # Page rendering, UI events, local/cloud coordination
│   ├── checklist.js    # Starter items, statuses, item normalization, legacy loading
│   ├── checklists.js   # Checklist collections, browser storage, and future type metadata
│   ├── grouping.js     # Group labels, group ordering, saved view preferences
│   ├── costs.js        # CAD formatting, totals, and cost-field event handling
│   ├── drag.js         # Same-category pointer and button-based reordering
│   ├── firebase.js     # Firebase SDK imports and project initialization
│   └── security.mjs    # HTML encoding and untrusted-input validation helpers
├── tests/
│   └── security.test.mjs # Dependency-free security regression tests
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

The original personal checklist remains at
`users/{userId}/checklist/current`, so existing accounts do not need a data move.
Additional personal checklists use separate documents at
`users/{userId}/checklist/{checklistId}`. Each document keeps its `items`,
`updatedAt`, and `schemaVersion` fields and may also include a display `name`
and a checklist `type`.

The per-user tab metadata is kept separately from item content:
`users/{userId}/workspaces/index` stores membership IDs, display names, and type identifiers for shared projects and older shared checklists;
`users/{userId}/workspaces/personal-checklists` stores personal checklist IDs,
names, and type identifiers; and
`users/{userId}/workspaces/closed-tabs` stores that user's closed-tab state.
None of these index documents contains checklist items. The current legacy checklist family is internally identified as `moving`; its registry
and browser collection helpers live in
`js/checklists.js`. New personal checklists are initialized from the same
generic starter list shown to new users.

Projects are the primary collaboration boundary. Private projects are indexed in
`users/{userId}/workspaces/projects` (or the browser key
`apartmentMovingProjects.v1` when signed out). A private project contains typed
references to existing resource records; its checklists and notebooks remain
private unless the owner chooses **Share project**. Sharing creates a separate
shared project copy and leaves the source project and source records unchanged.

A shared project's membership and metadata are stored under
`households/{projectId}` and `households/{projectId}/project/current`. Every
complete tool record is stored as a typed document under
`households/{projectId}/resources/{resourceId}` with a `resourceType`, title,
and complete `payload`. All of those records inherit the same project-member
read/write boundary. Inviting someone to a project shares the project, not a
single checklist. Project invitations are single-use, expire after seven days,
and support up to ten members including the owner. A project supports up to
three notebooks, and each notebook supports up to ten pages.

Checklists and notebooks in a shared project are collaboratively editable by
all members, including checklist items, costs, notes, and notebook pages. The
full-page `note.html` notebook hub shows every page as a tab and opens directly
on the selected page. It uses the same private or shared notebook resource as
the sidebar editor, so edits continue to synchronize across both views.
Older shared-checklist records remain supported for existing
accounts, but new sharing is initiated from the project in the sidebar.

Future tools must use the shared project resource contract: store the complete
tool record in `households/{projectId}/resources/{resourceId}`, identify it with
a stable `resourceType`, and keep all collaboration behind project membership.
Do not create separate feature-specific invitation or sharing systems. When a
private project is copied to a shared project, each resource type must also
provide a safe complete-content copy adapter; if a resource type has no adapter,
sharing must stop rather than silently omit that resource.

## Development notes

- Serve the folder through a local web server when testing. Browser ES modules
  generally should not be opened directly using a `file://` URL.
- Run the dependency-free security regression tests with `node --test tests/security.test.mjs` (Node.js 18 or later). These tests are regression checks, not proof of whole-application or production security.
- Vercel preview hosts are treated as local-only sandboxes by the app.
- Be careful when testing sign-in or cloud writes: the production Firebase
  project is separate from the static GitHub Pages files.
- Export a JSON backup before substantial checklist or synchronization changes.


## Shared projects and legacy shared checklists

New collaboration starts from **Share project** in the project sidebar. Sharing creates a separate copy of the private project and its supported checklist and notebook resources; it leaves the source project and source records unchanged. Once created, the shared copy is collaboratively editable by all project members. A project invitation gives access to the complete project, not just one checklist. Invitations are single-use, expire after seven days, and support up to ten members including the owner. Invitation tokens contain 256 bits of randomness and remain in the URL fragment.

Older shared-checklist records and invitations remain supported for compatibility. They continue to store checklist content under `households/{householdId}/checklist/current` and use the existing item-level merge. New project resources are stored under `households/{projectId}/resources/{resourceId}` and use project membership as their authorization boundary. Each user's `users/{userId}/workspaces/index` document stores shared project and legacy shared-checklist membership IDs, names, and type identifiers only; resource content is not copied into this index. Personal checklist metadata and closed-tab state remain in separate private documents so older clients cannot overwrite new tab data.

### Firestore security rules

The `firestore.rules` file includes the access rules for personal records, legacy shared checklists, shared project metadata, project resources, invitations, and deletion. Review the complete file and verify it matches the intended data paths before publishing it in Firebase Console under Firestore Database → Rules. Do not deploy the application code ahead of the matching rules, and never replace the rules with public read/write access.

Project invitations are accepted only while the project is active. Membership creation and invitation consumption are validated together by Firestore rules. A person must sign in before joining. The invitation token is private and should only be sent to the intended project member.


## Checklist storage and privacy

- **Signed out:** checklist item data is stored in browser `localStorage`. It is
  specific to that browser profile and does not automatically move to another
  device. The multi-checklist collection uses `apartmentMovingChecklists.v1`;
  the original `apartmentMoveMaster.v5` key remains as a compatibility/recovery
  copy for the active checklist.
- **Signed in — personal:** each personal checklist is stored in its own
  Firestore document under `users/{userId}/checklist/{checklistId}`. Existing
  personal data in the legacy `current` document is preserved.
- **Signed-in tab metadata:** personal checklist names and IDs are stored in
  `users/{userId}/workspaces/personal-checklists`; closed/open state is stored
  in `users/{userId}/workspaces/closed-tabs`. The older shared index remains
  separate. These documents contain metadata, not checklist item content.
- **Signed in — legacy shared checklist:** older checklist-sharing records
  remain at `households/{householdId}/checklist/current` for compatibility.
  New collaboration uses the shared project and resource paths described above.
  Removing a legacy shared tab only removes it from the current user's index;
  it does not delete data for other household members.
- **Public GitHub repository:** the repository contains application source,
  generic starter content, and public Firebase web-app configuration.
  It does not contain users' personal checklist documents or browser storage.
  The deployed Firestore security rules must match `firestore.rules` so personal
  documents stay restricted to their signed-in owner.

Closing a tab hides it without deleting its data. Closed personal checklists can
be reopened or permanently deleted from the **Closed** menu. When the last open
tab is closed, a fresh starter checklist is opened automatically. Every new
personal checklist starts from the public starter template.

## Public privacy policy

The visitor-facing privacy notice is published at `privacy.html` and linked from the
footer of the checklist. Keep its descriptions aligned with private per-account
notebooks as well as checklist storage. Keep it accurate whenever authentication, local/browser
storage, Firestore data, shared-list behaviour, hosting, analytics, advertising, or
other third-party services change. The policy currently contains a placeholder for a
monitored privacy contact email; replace it before publicly promoting the Service.
