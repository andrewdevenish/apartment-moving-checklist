/*
 * Project containers and extensible tool references.
 *
 * Private projects organize existing feature records through references.
 * Shared projects store complete typed resource records under a project-level
 * membership boundary. Each private reference records its feature type, source
 * ID, and source scope so future tools can use the same sharing contract.
 */

export const PROJECTS_STORAGE_KEY = "apartmentMovingProjects.v1";
export const PROJECT_SIDEBAR_COLLAPSED_KEY = "apartmentMovingProjectsSidebarCollapsed.v1";
export const PROJECT_SCHEMA_VERSION = 1;
export const DEFAULT_PROJECT_NAME = "Moving";

export const PROJECT_RESOURCE_TYPES = Object.freeze({
  CHECKLIST: "checklist",
  NOTES: "notes",
  TASKS: "tasks",
  CALENDAR: "calendar",
  BUDGET: "budget",
  FILES: "files"
});

/**
 * Registry for project-level tool types. Checklists and notebooks are enabled;
 * future tools remain disabled until their data modules and copy adapters exist.
 */
export const PROJECT_TOOL_REGISTRY = Object.freeze({
  [PROJECT_RESOURCE_TYPES.CHECKLIST]: Object.freeze({ label: "Checklists", enabled: true }),
  [PROJECT_RESOURCE_TYPES.NOTES]: Object.freeze({ label: "Notebooks", enabled: true }),
  [PROJECT_RESOURCE_TYPES.TASKS]: Object.freeze({ label: "Tasks", enabled: false }),
  [PROJECT_RESOURCE_TYPES.CALENDAR]: Object.freeze({ label: "Calendar", enabled: false }),
  [PROJECT_RESOURCE_TYPES.BUDGET]: Object.freeze({ label: "Budget", enabled: false }),
  [PROJECT_RESOURCE_TYPES.FILES]: Object.freeze({ label: "Files", enabled: false })
});

/** Create a project container that can hold any number of future tool references. */
export function createProjectRecord(name, id = crypto.randomUUID()) {
  const now = Date.now();
  return {
    id,
    name: String(name || "New project").trim().slice(0, 60) || "New project",
    createdAt: now,
    updatedAt: now,
    collapsed: false,
    resources: []
  };
}

/** Create a lightweight pointer to a feature's own data record. */
export function createProjectResource({
  type,
  sourceId,
  sourceKind = "personal",
  title = ""
}) {
  const safeType = String(type || "").trim().toLowerCase();
  const safeSourceId = String(sourceId || "").trim();
  const safeSourceKind = String(sourceKind || "personal").trim().toLowerCase();

  if (!safeType || !safeSourceId) {
    throw new Error("A project resource needs a type and source ID.");
  }

  return {
    id: `${safeType}:${safeSourceKind}:${safeSourceId}`,
    type: safeType,
    sourceId: safeSourceId,
    sourceKind: safeSourceKind,
    title: String(title || "").trim().slice(0, 120),
    createdAt: Date.now()
  };
}

/** Find the project that currently contains a particular resource reference. */
export function findProjectForResource(store, resource) {
  if (!store?.projects || !resource) return null;

  return store.projects.find(project =>
    project.resources?.some(entry =>
      entry.type === resource.type &&
      entry.sourceId === resource.sourceId &&
      entry.sourceKind === resource.sourceKind
    )
  ) || null;
}

/** Add a resource to one project, moving an existing reference rather than duplicating it. */
export function addProjectResource(store, projectId, resource) {
  if (!store?.projects?.length) {
    throw new Error("Create a project before adding a resource.");
  }

  const target = store.projects.find(project => project.id === projectId) ||
    store.projects[0];

  for (const project of store.projects) {
    project.resources = (project.resources || []).filter(entry =>
      !(entry.type === resource.type &&
        entry.sourceId === resource.sourceId &&
        entry.sourceKind === resource.sourceKind)
    );
  }

  target.resources.push({ ...resource });
  target.updatedAt = Date.now();
  return target;
}

/** Remove one reference without deleting the feature's actual content. */
export function removeProjectResource(store, resource) {
  if (!store?.projects) return;

  for (const project of store.projects) {
    project.resources = (project.resources || []).filter(entry =>
      !(entry.type === resource.type &&
        entry.sourceId === resource.sourceId &&
        entry.sourceKind === resource.sourceKind)
    );
    project.updatedAt = Date.now();
  }
}

/** Return a safe copy for keeping browser-only and signed-in project indexes separate. */
export function cloneProjectStore(store) {
  return {
    schemaVersion: PROJECT_SCHEMA_VERSION,
    activeProjectId: store?.activeProjectId || null,
    projects: (store?.projects || []).map(project => ({
      ...project,
      resources: (project.resources || []).map(resource => ({ ...resource }))
    }))
  };
}

/**
 * Normalize the project index and attach any existing checklists that predate
 * projects. Checklist documents themselves are never moved or rewritten here.
 */
export function normalizeProjectStore(saved, checklistEntries = [], activeResource = null) {
  const projects = Array.isArray(saved?.projects)
    ? saved.projects
        .filter(project => project && typeof project.id === "string")
        .map(project => ({
          id: project.id,
          name: String(project.name || "New project").trim().slice(0, 60) || "New project",
          createdAt: project.createdAt || Date.now(),
          updatedAt: project.updatedAt || Date.now(),
          collapsed: Boolean(project.collapsed),
          sharedProjectId: typeof project.sharedProjectId === "string" ? project.sharedProjectId : null,
          ownerUid: typeof project.ownerUid === "string" ? project.ownerUid : null,
          resources: Array.isArray(project.resources)
            ? project.resources
                .filter(resource =>
                  resource &&
                  typeof resource.type === "string" &&
                  typeof resource.sourceId === "string"
                )
                .map(resource => ({
                  id: String(resource.id || `${resource.type}:${resource.sourceKind || "personal"}:${resource.sourceId}`),
                  type: resource.type.toLowerCase(),
                  sourceId: resource.sourceId,
                  sourceKind: String(resource.sourceKind || "personal").toLowerCase(),
                  title: String(resource.title || "").slice(0, 120),
                  order: Number.isInteger(resource.order) && resource.order >= 0 ? resource.order : 0,
                  createdAt: resource.createdAt || Date.now()
                }))
            : []
        }))
    : [];

  if (!projects.length) {
    projects.push(createProjectRecord(DEFAULT_PROJECT_NAME));
  }

  const validChecklistKeys = new Set(
    checklistEntries.map(entry => `${entry.kind || "personal"}:${entry.id}`)
  );

  // Remove dead checklist links while retaining unknown resource types for
  // forward compatibility with future notes, task boards, calendars, and files.
  for (const project of projects) {
    project.resources = project.resources.filter(resource =>
      resource.type !== PROJECT_RESOURCE_TYPES.CHECKLIST ||
      validChecklistKeys.has(`${resource.sourceKind}:${resource.sourceId}`)
    );
  }

  // Shared projects may be attached from the membership index after this private index loads.
  let activeProjectId = typeof saved?.activeProjectId === "string"
    ? saved.activeProjectId
    : projects[0].id;

  // Preserve all existing checklists by linking missing records into the
  // selected project. This is additive metadata-only migration.
  for (const entry of checklistEntries) {
    const resource = createProjectResource({
      type: PROJECT_RESOURCE_TYPES.CHECKLIST,
      sourceId: entry.id,
      sourceKind: entry.kind || "personal",
      title: entry.name
    });

    if (!findProjectForResource({ projects }, resource)) {
      const target = projects.find(project => project.id === activeProjectId) || projects[0];
      target.resources.push(resource);
      target.updatedAt = Date.now();
    }
  }

  if (activeResource) {
    const activeProject = findProjectForResource({ projects }, activeResource);
    if (activeProject) activeProjectId = activeProject.id;
  }

  return {
    schemaVersion: PROJECT_SCHEMA_VERSION,
    activeProjectId,
    projects
  };
}
