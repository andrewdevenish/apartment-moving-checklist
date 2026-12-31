# AGENTS.md — Apartment Moving Checklist

## Project overview
- Repository: `andrewdevenish/apartment-moving-checklist`
- Live site: https://andrewdevenish.github.io/apartment-moving-checklist/
- Main application: `index.html` (static HTML, CSS, and JavaScript)
- Hosting: GitHub Pages, published from the root of the `main` branch.
- Backend: Firebase Authentication and Cloud Firestore.
- Firebase project ID: `apartment-moving-checklist`
- Personal Firestore data path: `users/{userId}/checklist/{checklistId}`

This is an actively used personal application. Preserve existing user data and working behaviour. The owner is not a professional developer; explain technical changes and risks in plain English.

## Core working rules
1. Read the current code before changing it. Do not rely on old conversation summaries or assumptions about the current implementation.
2. Understand the relevant feature end-to-end before editing. Search related HTML, CSS, JavaScript, event handlers, data transformations, and Firebase persistence paths.
3. Make the smallest coherent change that satisfies the request. Avoid unrelated refactors and dependency additions.
4. Preserve existing functionality unless the user explicitly asks to remove or replace it.
5. Do not change Firebase project configuration, authentication, Firestore collection/document paths, data formats, or security rules without explicit approval and a clear migration/safety plan.
6. Never delete, reset, overwrite, or bulk-migrate existing Firestore data as part of routine development.
7. Never commit passwords, access tokens, private keys, service-account credentials, or other secrets. Firebase web app configuration is client-side configuration, not a substitute for Firestore security rules.
8. Treat checklist content and costs as user data. Preserve values, IDs, statuses, categories, ordering, and custom entries when changing the UI or data model.
9. Do not claim a feature is tested unless the relevant test was actually run. Distinguish static code inspection, automated tests, and real browser/device testing.
10. Explain what changed, what was tested, what was not tested, and any manual steps required.

## Important application behaviour to preserve
- Firebase Authentication and per-user Firestore cloud synchronization.
- Checklist item creation, editing, deletion, status changes, and category handling.
- User-editable per-item estimated costs and live-updating cost totals.
- Cost editing must not lose keyboard focus because of cloud snapshots or unnecessary rerenders. Preserve the existing deferred-save/on-blur behaviour unless intentionally redesigning it with equivalent or better UX.
- Filtering, searching, sorting, category views, and manual ordering.
- Manual drag reordering must remain scoped to the item's own category and persist across refreshes/devices where supported.
- Import/export backup functionality.
- Browser-style tabs for multiple personal checklists, closed-tab recovery, and permanent deletion.
- Responsive usability on desktop and mobile browsers.
- Existing seeded checklist data and user-created checklist entries.

Do not assume every item in the initial seed list should be purchased. The roommate may furnish shared living-room areas; avoid reintroducing shared furniture purchases unless the user asks.

## Firebase and data safety
- Authentication and Firestore rules are security-critical. Do not weaken rules to make a feature work.
- The intended Firestore rule restricts each signed-in user to their own `users/{userId}/checklist/{documentId}` documents. Verify the actual deployed rules before proposing changes; this file is guidance, not proof of current production configuration.
- Test data operations with a test account or isolated test project whenever possible. Do not experiment on live checklist data.
- Do not expose private checklist contents in logs, screenshots, test fixtures, or public issues.
- If a change requires a schema migration, first describe the existing and proposed schemas, backup/rollback strategy, and old-client compatibility. Wait for approval before applying it.

## Development and Git workflow
- Treat `main` as production: GitHub Pages publishes it.
- For non-trivial work, create a descriptive feature branch (for example, `feature/custom-category-management` or `fix/mobile-drag-reorder`).
- Keep each change focused and make reviewable commits.
- Do not force-push, rewrite shared history, delete branches, or merge into `main` without explicit approval.
- Before editing, check the working tree and current branch. Never discard uncommitted user changes.
- Before committing, review the complete diff for accidental changes, secrets, unrelated formatting churn, and regressions.
- After approval, merge the feature branch into `main` using a normal merge or pull request. Confirm the resulting commit and allow GitHub Pages time to deploy.
- Do not change repository visibility, GitHub permissions, connected apps, or deployment settings without explicit approval.

## Testing expectations
For every change:
1. Run available syntax/static checks relevant to the files changed.
2. Run existing automated tests, if present.
3. Add or update tests for important new behaviour when practical.
4. For UI changes, test the actual page in a browser when browser automation is available. Check desktop and narrow/mobile layouts.
5. For Firebase changes, test authentication, reads, writes, and cross-device sync without risking production data.
6. Report checks that could not be performed.

Prioritize regression checks for:
- Editing a cost and confirming the field retains focus while typing.
- Confirming cost totals update accurately.
- Adding, editing, deleting, and changing an item's status.
- Creating and selecting categories.
- Reordering within a category and confirming the order persists.
- Refreshing and verifying cloud-synced data remains intact.
- Import/export and print.
- Mobile layout and touch interactions.

## Communication
- The user prefers direct, neutral language and plain-English explanations.
- Do not assume the user knows Git, branches, terminals, build tools, or programming terminology. Explain consequential choices briefly.
- Before risky actions, state what could be affected and request approval.
- Do not present speculative testing as completed testing.
- At the end of a task, provide a concise summary, branch/commit details, tests performed, limitations, and the live URL if production was updated.


## Multiple checklist tabs

Personal checklists remain individual documents below the user's existing
`checklist` collection. The legacy `current` document is preserved for existing
accounts. The legacy `workspaces/index` document stores shared checklist names and IDs.
Personal checklist metadata is stored in `workspaces/personal-checklists`, and
each user's closed-tab IDs are stored in `workspaces/closed-tabs`. These
documents are separate so older app versions cannot overwrite new tab metadata.
Browser-only checklists use the local collection key
`apartmentMovingChecklists.v1`. The current checklist type is `moving`; extend
the type registry in `js/checklists.js` when a future checklist family is
explicitly introduced. Never copy item content into the public repository.

## Privacy policy maintenance
- The public privacy policy is `privacy.html`; keep its descriptions aligned with the live application and its actual Firebase configuration/rules.
- Any change that adds data collection, new account fields, integrations, analytics, advertising, sharing, or retention behaviour must include a privacy-policy review before deployment.
- Do not claim that cloud checklist content is end-to-end encrypted. Firebase administrator access can expose cloud records to project administrators.
- Never copy user checklist contents, account data, invitation tokens, or private records into the public repository, issues, test fixtures, or screenshots.


## Projects and tool resources
- `js/projects.js` defines project containers and generic typed resource references.
- Project indexes are stored separately at `users/{userId}/workspaces/projects` for signed-in users and in `apartmentMovingProjects.v1` for browser-only use.
- A project resource is a pointer (`type`, `sourceId`, `sourceKind`, and display title), not a copy of the feature's content. Checklists point to their existing records. Notes point to independent notebook records stored at `users/{userId}/workspaces/notes-{notebookId}` for signed-in users or in `apartmentMovingNotes.v1` for browser-only use.
- Each project supports up to three notebook references. Each notebook supports up to ten pages. Notebook text must remain separate from checklist documents and project metadata. The generic per-user workspace Firestore rule already covers notebook documents; review this path if the rules are later narrowed.
- Notebook page content is private to the account that owns the project index. A notebook in a project that references a shared checklist is not itself shared with household members.
- Existing checklist document paths and contents must remain unchanged. The initial project setup links existing checklists into a default project as a metadata-only migration.
- Project organization is private to each account, including the way that account groups shared checklist references. Shared checklist contents and membership continue to follow the existing household model.
- Deleting a project container must never delete its referenced checklist content. Move its resources to another project first.
- If project metadata fields or storage paths change, keep `privacy.html` and `README.md` aligned. Do not add new Firestore paths without a security-rules review.
