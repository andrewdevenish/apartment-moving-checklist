import {
  PREVIEW_MODE, auth, db, doc, collection, getDocs, getDoc, setDoc, deleteDoc,
  runTransaction, writeBatch, serverTimestamp, onAuthStateChanged, signOut,
  sendPasswordResetEmail, unlink, linkWithPopup, linkWithCredential, reauthenticateWithCredential,
  reauthenticateWithPopup, EmailAuthProvider, GoogleAuthProvider, deleteUser
} from "./firebase.js";

const $ = id => document.getElementById(id);
let currentUser = null;

function status(message, isError = false) {
  $("accountStatus").textContent = message;
  $("accountStatus").style.color = isError ? "#ffc5c9" : "var(--on-dark-muted)";
}

function friendlyAuthError(error) {
  const messages = {
    "auth/wrong-password": "The password was not accepted. Check it and try again.",
    "auth/invalid-credential": "The sign-in details could not be verified. Check them and try again.",
    "auth/requires-recent-login": "Firebase requires a fresh sign-in. Sign out, sign back in, and retry.",
    "auth/credential-already-in-use": "That Google account is already connected to another checklist account. No data was merged.",
    "auth/email-already-in-use": "That email address is already associated with an account.",
    "auth/popup-closed-by-user": "The Google window was closed before the action finished.",
    "auth/popup-blocked": "Your browser blocked the Google window. Allow pop-ups for this site and try again.",
    "auth/network-request-failed": "A network error interrupted the request. Check your connection and try again."
  };
  return messages[error?.code] || "The request could not be completed. Please try again.";
}

function requestPasswordForDeletion() {
  return new Promise(resolve => {
    const dialog = $("deleteVerificationDialog");
    const form = $("deleteVerificationForm");
    const input = $("deleteVerificationPassword");
    const cancel = $("cancelDeleteVerification");
    const finish = value => {
      form.removeEventListener("submit", submit);
      cancel.removeEventListener("click", cancelRequest);
      dialog.removeEventListener("cancel", cancelRequest);
      input.value = "";
      if (dialog.open) dialog.close();
      resolve(value);
    };
    const submit = event => {
      event.preventDefault();
      if (!form.reportValidity()) return;
      finish(input.value);
    };
    const cancelRequest = () => finish(null);
    form.addEventListener("submit", submit);
    cancel.addEventListener("click", cancelRequest);
    dialog.addEventListener("cancel", cancelRequest, { once: true });
    dialog.showModal();
    input.focus();
  });
}

function clearLocalChecklistData() {
  const keys = [
    "apartmentMovingChecklists.v1",
    "apartmentMovingNotes.v1",
    "apartmentMovingProjects.v1",
    "apartmentMovingProjectsSidebarCollapsed.v1",
    "apartmentMovingActiveChecklistId.v1",
    "apartmentMovingSharedWorkspaceId",
    "apartmentMoveMaster.v5",
    "apartmentMoveMaster.v5.groupBy",
    "apartmentMoveMaster.v5.collapsedGroups",
    "apartmentMoveMaster.v4",
    "apartmentMoveMaster.v4.groupBy",
    "apartmentMoveMaster.v4.collapsedGroups",
    "apartmentMoveMaster.v3",
    "apartmentMoveMaster.v3.groupBy",
    "apartmentMoveMaster.v3.collapsedGroups",
    "apartmentMoveMaster.v2",
    "apartmentMoveMaster.v2.groupBy",
    "apartmentMoveMaster.v2.collapsedGroups"
  ];
  for (const key of keys) {
    try { localStorage.removeItem(key); } catch { /* Best-effort browser cleanup. */ }
  }
}

function providersFor(user) {
  return new Set(user.providerData.map(provider => provider.providerId));
}

function renderAccount(user) {
  currentUser = user;
  if (!user) {
    status("You are signed out. Return to the checklist to sign in or register.", true);
    return;
  }

  const providers = providersFor(user);
  const hasPassword = providers.has("password");
  const hasGoogle = providers.has("google.com");

  $("accountDetails").hidden = false;
  $("googleCard").hidden = false;
  $("signOutCard").hidden = false;
  $("deleteCard").hidden = false;
  $("accountEmail").textContent = user.email || "No email address is available";
  $("providerDetails").textContent = "Sign-in methods: " +
    [...providers].map(provider => provider === "google.com" ? "Google" : provider === "password" ? "Email and password" : provider).join(", ");

  $("googleDescription").textContent = hasGoogle
    ? (hasPassword
        ? "A Google account is connected. You can disconnect it and continue signing in with your email and password."
        : "Google is your only sign-in method. Add a password before disconnecting Google.")
    : "Connect a Google account to sign in to this same checklist account with Google.";
  $("googleAction").textContent = hasGoogle ? "Disconnect Google account" : "Connect Google account";
  $("googleAction").disabled = hasGoogle && !hasPassword;
  $("passwordCard").hidden = !hasPassword;
  $("addPasswordCard").hidden = !(hasGoogle && !hasPassword);
  status("Account settings loaded.");
}

if (PREVIEW_MODE) {
  status("Preview sandbox: account management is disabled here. Return to the live GitHub Pages site to manage your account.", true);
} else {
  onAuthStateChanged(auth, async user => {
    if (!user) {
      renderAccount(null);
      $("accountDetails").hidden = true;
      $("googleCard").hidden = true;
      $("passwordCard").hidden = true;
      $("addPasswordCard").hidden = true;
      $("signOutCard").hidden = true;
      $("deleteCard").hidden = true;
      return;
    }

    renderAccount(user);
    try {
      const marker = await getDoc(doc(db, "users", user.uid, "account", "status"));
      if (marker.exists() && marker.data().deleted === true) {
        $("googleAction").disabled = true;
        $("addPasswordAction").disabled = true;
        $("resetPassword").disabled = true;
        status("Account deletion has already removed your saved data. Select Delete account again to finish removing the sign-in account.", true);
      }
    } catch {
      status("Account details loaded, but the deletion status could not be checked. Try again when online.", true);
    }
  });
}

$("googleAction").addEventListener("click", async () => {
  const button = $("googleAction");
  if (!currentUser || button.disabled) return;
  button.disabled = true;
  let successMessage = "";
  try {
    if (providersFor(currentUser).has("google.com")) {
      const result = await unlink(currentUser, "google.com");
      currentUser = result.user;
      successMessage = "Google has been disconnected from your account.";
    } else {
      const result = await linkWithPopup(currentUser, new GoogleAuthProvider());
      currentUser = result.user;
      successMessage = "Google is now connected to this account.";
    }
    renderAccount(auth.currentUser);
    status(successMessage);
  } catch (error) {
    const messages = {
      "auth/credential-already-in-use": "That Google account is already connected to a different checklist account. No accounts or checklist data were merged.",
      "auth/email-already-in-use": "That Google email is already associated with another checklist account. Nothing was changed.",
      "auth/popup-closed-by-user": "The Google sign-in window was closed before the connection finished.",
      "auth/popup-blocked": "Your browser blocked the Google window. Allow pop-ups for this site and try again."
    };
    status(messages[error.code] || friendlyAuthError(error), true);
  } finally {
    if (currentUser) {
      const providers = providersFor(currentUser);
      button.disabled = providers.has("google.com") && !providers.has("password");
    } else {
      button.disabled = false;
    }
  }
});

$("addPasswordAction").addEventListener("click", async () => {
  if (!currentUser || !currentUser.email) return;
  const button = $("addPasswordAction");
  const input = $("newAccountPassword");
  const password = input.value;
  if (password.length < 8) {
    status("Use a password with at least eight characters.", true);
    input.focus();
    return;
  }

  button.disabled = true;
  try {
    await reauthenticateWithPopup(currentUser, new GoogleAuthProvider());
    const credential = EmailAuthProvider.credential(currentUser.email, password);
    const result = await linkWithCredential(currentUser, credential);
    currentUser = result.user;
    input.value = "";
    renderAccount(auth.currentUser);
    status("Email and password sign-in has been added. You can now disconnect Google if you choose.");
  } catch (error) {
    const messages = {
      "auth/provider-already-linked": "This account already has an email/password sign-in method.",
      "auth/credential-already-in-use": "That email/password credential is already linked to another account. No accounts or checklist data were merged.",
      "auth/weak-password": "Choose a stronger password with at least eight characters."
    };
    status(messages[error.code] || friendlyAuthError(error), true);
  } finally {
    input.value = "";
    button.disabled = false;
  }
});

$("resetPassword").addEventListener("click", async () => {
  if (!currentUser?.email) return;
  try {
    await sendPasswordResetEmail(auth, currentUser.email);
    status("Password-reset email sent to " + currentUser.email + ". Check your inbox and follow the link.");
  } catch (error) {
    status(friendlyAuthError(error), true);
  }
});

$("accountSignOut").addEventListener("click", async () => {
  try {
    await signOut(auth);
    location.href = "./index.html";
  } catch (error) {
    status("Could not sign out: " + friendlyAuthError(error), true);
  }
});

async function reauthenticateForDeletion(user) {
  const providers = providersFor(user);
  if (providers.has("password")) {
    const password = await requestPasswordForDeletion();
    if (password === null) return false;
    const credential = EmailAuthProvider.credential(user.email, password);
    await reauthenticateWithCredential(user, credential);
    return true;
  }
  if (providers.has("google.com")) {
    await reauthenticateWithPopup(user, new GoogleAuthProvider());
    return true;
  }
  throw new Error("This account has no supported sign-in method for security verification.");
}

async function removeAccountData(user) {
  const uid = user.uid;
  const indexReference = doc(db, "users", uid, "workspaces", "index");
  const workspacesSnapshot = await getDoc(indexReference);
  const workspaceIds = Array.isArray(workspacesSnapshot.data()?.workspaces)
    ? [...new Set(workspacesSnapshot.data().workspaces
        .map(entry => entry?.id)
        .filter(id => typeof id === "string" && id.length > 0 && id.length <= 128))]
    : [];

  for (const workspaceId of workspaceIds) {
    const householdReference = doc(db, "households", workspaceId);
    const membershipReference = doc(db, "households", workspaceId, "members", uid);
    const checklistReference = doc(db, "households", workspaceId, "checklist", "current");
    const projectReference = doc(db, "households", workspaceId, "project", "current");
    const [household, membership, project] = await Promise.all([
      getDoc(householdReference), getDoc(membershipReference), getDoc(projectReference)
    ]);
    if (!household.exists()) {
      // Clean up an orphaned membership if its household document is already gone.
      if (membership.exists()) await deleteDoc(membershipReference);
      continue;
    }

    if (household.data().ownerUid === uid) {
      // Tombstone first so members cannot recreate data while the owner cleans up.
      if (project.exists() && project.data()?.deleted !== true) {
        await setDoc(projectReference, {
          ...project.data(), deleted: true, deletedAt: serverTimestamp(), updatedAt: serverTimestamp()
        });
      }
      if (project.exists()) {
        const resources = await getDocs(collection(db, "households", workspaceId, "resources"));
        for (let offset = 0; offset < resources.docs.length; offset += 400) {
          const batch = writeBatch(db);
          for (const resource of resources.docs.slice(offset, offset + 400)) batch.delete(resource.ref);
          await batch.commit();
        }
      }

      await runTransaction(db, async transaction => {
        const [freshHousehold, freshMembership, freshChecklist, freshProject] = await Promise.all([
          transaction.get(householdReference), transaction.get(membershipReference),
          transaction.get(checklistReference), transaction.get(projectReference)
        ]);
        if (!freshHousehold.exists() || freshHousehold.data().ownerUid !== uid) return;
        // The project root was already tombstoned before its resources were removed.
        if (freshProject.exists() && freshProject.data()?.deleted !== true) {
          transaction.update(projectReference, { deleted: true, deletedAt: serverTimestamp(), updatedAt: serverTimestamp() });
        }
        if (!freshChecklist.exists() || freshChecklist.data().deleted !== true) {
          transaction.set(checklistReference, {
            items: [], name: "Deleted shared checklist", deleted: true,
            deletedAt: serverTimestamp(), updatedAt: serverTimestamp(), schemaVersion: 1
          });
        }
        const oldCount = freshHousehold.data().memberCount;
        const remainingCount = Number.isInteger(oldCount) ? Math.max(0, oldCount - (freshMembership.exists() ? 1 : 0)) : 0;
        transaction.update(householdReference, { ownerUid: null, name: "Deleted shared checklist", memberCount: remainingCount });
        if (freshMembership.exists()) transaction.delete(membershipReference);
      });    } else if (membership.exists()) {
      // A departing non-owner is removed without affecting the shared list.
      await runTransaction(db, async transaction => {
        const [freshHousehold, freshMembership] = await Promise.all([
          transaction.get(householdReference),
          transaction.get(membershipReference)
        ]);
        if (!freshMembership.exists()) return;
        if (freshHousehold.exists() && Number.isInteger(freshHousehold.data().memberCount)) {
          transaction.update(householdReference, {
            memberCount: Math.max(0, freshHousehold.data().memberCount - 1)
          });
        }
        transaction.delete(membershipReference);
      });
    }
  }

  // Delete personal content first. Keep the shared-workspace index until last
  // so a failed cleanup can be retried with the household IDs still available.
  const [personalDocs, workspaceDocs, createdInviteDocs] = await Promise.all([
    getDocs(collection(db, "users", uid, "checklist")),
    getDocs(collection(db, "users", uid, "workspaces")),
    getDocs(collection(db, "users", uid, "createdInvites"))
  ]);

  // Revoke invitations created by this account before deleting their private
  // tracking records. Older invitations without a tracking record may remain
  // until their expiry/maintenance cleanup.
  for (const trackingDoc of createdInviteDocs.docs) {
    const inviteReference = doc(db, "householdInvites", trackingDoc.id);
    const inviteSnapshot = await getDoc(inviteReference);
    if (inviteSnapshot.exists()) await deleteDoc(inviteReference);
    await deleteDoc(trackingDoc.ref);
  }

  for (const snapshot of personalDocs.docs) await deleteDoc(snapshot.ref);

  const indexDoc = workspaceDocs.docs.find(snapshot => snapshot.id === "index");
  for (const snapshot of workspaceDocs.docs) {
    if (snapshot.id !== "index") await deleteDoc(snapshot.ref);
  }
  if (indexDoc) await deleteDoc(indexDoc.ref);
}

$("deleteAccount").addEventListener("click", async () => {
  const user = currentUser;
  const button = $("deleteAccount");
  if (!user || button.disabled) return;
  const confirmed = window.confirm(
    "Permanently delete this account? Your personal cloud checklists and private project data will be deleted. Local copies on other devices or browsers cannot be erased remotely. Shared projects you own, including every checklist, notebook, and other project resource, will be deleted for all project members. Shared projects you joined will remain for the other members. This cannot be undone."
  );
  if (!confirmed) return;

  button.disabled = true;
  try {
    status("Verifying your identity…");
    if (!await reauthenticateForDeletion(user)) {
      status("Account deletion cancelled.");
      return;
    }

    const accountStatusReference = doc(db, "users", user.uid, "account", "status");
    const accountStatusSnapshot = await getDoc(accountStatusReference);
    if (!accountStatusSnapshot.exists() || accountStatusSnapshot.data().deleted !== true) {
      status("Removing your saved checklist data…");
      await removeAccountData(user);
      // This irreversible marker blocks stale ID tokens on other devices from
      // recreating personal or shared data after the Auth user is deleted.
      await setDoc(accountStatusReference, {
        deleted: true,
        deletedAt: serverTimestamp()
      });
    }
    await deleteUser(user);
    clearLocalChecklistData();
    status("Your account has been deleted. Redirecting…");
    location.replace("./index.html");
  } catch (error) {
    status("Account deletion did not finish: " + friendlyAuthError(error) +
      " Completed cleanup steps are safe to retry from this page.", true);
  } finally {
    button.disabled = false;
  }
});
