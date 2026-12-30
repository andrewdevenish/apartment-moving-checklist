import {
  auth, db, doc, collection, getDocs, getDoc, setDoc, deleteDoc,
  runTransaction, serverTimestamp, onAuthStateChanged, signOut,
  sendPasswordResetEmail, unlink, reauthenticateWithCredential,
  reauthenticateWithPopup, EmailAuthProvider, GoogleAuthProvider, deleteUser
} from "./firebase.js";

const $ = id => document.getElementById(id);
let currentUser = null;

function status(message, isError = false) {
  $("accountStatus").textContent = message;
  $("accountStatus").style.color = isError ? "#ffc5c9" : "var(--on-dark-muted)";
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
        : "Google is your only sign-in method. Add another sign-in method before disconnecting Google.")
    : "Connect a Google account to sign in to this same checklist account with Google.";
  $("googleAction").textContent = hasGoogle ? "Disconnect Google account" : "Connect Google account";
  $("googleAction").disabled = hasGoogle && !hasPassword;
  $("passwordCard").hidden = !hasPassword;
  status("Account settings loaded.");
}

onAuthStateChanged(auth, user => {
  if (!user) {
    renderAccount(null);
    $("accountDetails").hidden = true;
    $("googleCard").hidden = true;
    $("passwordCard").hidden = true;
    $("signOutCard").hidden = true;
    $("deleteCard").hidden = true;
    return;
  }
  renderAccount(user);
});

$("googleAction").addEventListener("click", async () => {
  if (!currentUser) return;
  try {
    if (providersFor(currentUser).has("google.com")) {
      await unlink(currentUser, "google.com");
      status("Google has been disconnected from your account.");
    } else {
      await linkWithGoogle(currentUser);
      status("Google is now connected to this account.");
    }
    renderAccount(auth.currentUser);
  } catch (error) {
    const messages = {
      "auth/credential-already-in-use": "That Google account is already connected to a different checklist account. No accounts or checklist data were merged.",
      "auth/email-already-in-use": "That Google email is already associated with another checklist account. Nothing was changed.",
      "auth/popup-closed-by-user": "The Google sign-in window was closed before the connection finished.",
      "auth/popup-blocked": "Your browser blocked the Google window. Allow pop-ups for this site and try again."
    };
    status(messages[error.code] || error.message, true);
  }
});

async function linkWithGoogle(user) {
  const { linkWithPopup } = await import("./firebase.js");
  return linkWithPopup(user, new GoogleAuthProvider());
}

$("resetPassword").addEventListener("click", async () => {
  if (!currentUser?.email) return;
  try {
    await sendPasswordResetEmail(auth, currentUser.email);
    status("Password-reset email sent to " + currentUser.email + ". Check your inbox and follow the link.");
  } catch (error) {
    status(error.message, true);
  }
});

$("accountSignOut").addEventListener("click", async () => {
  try {
    await signOut(auth);
    location.href = "./index.html";
  } catch (error) {
    status("Could not sign out: " + error.message, true);
  }
});

async function reauthenticateForDeletion(user) {
  const providers = providersFor(user);
  if (providers.has("password")) {
    const password = window.prompt("For security, enter your current password to confirm account deletion:");
    if (password === null) return false;
    const credential = EmailAuthProvider.credential(user.email, password);
    await reauthenticateWithCredential(user, credential);
    return true;
  }
  if (providers.has("google.com")) {
    await reauthenticateWithPopup(user, new GoogleAuthProvider());
    return true;
  }
  throw new Error("This account has no supported sign-in method for security verification. Contact support before deleting it.");
}

async function removeAccountData(user) {
  const uid = user.uid;
  const workspacesSnapshot = await getDoc(doc(db, "users", uid, "workspaces", "index"));
  const workspaceIds = Array.isArray(workspacesSnapshot.data()?.workspaces)
    ? [...new Set(workspacesSnapshot.data().workspaces.map(entry => entry?.id).filter(Boolean))]
    : [];

  // Shared lists owned by this user are tombstoned and emptied. Other members'
  // live listeners detect the deletion and remove the shared tab from their accounts.
  for (const workspaceId of workspaceIds) {
    const householdRef = doc(db, "households", workspaceId);
    const [household, membership] = await Promise.all([
      getDoc(householdRef),
      getDoc(doc(db, "households", workspaceId, "members", uid))
    ]);
    if (!membership.exists() || !household.exists()) continue;

    if (household.data().ownerUid === uid) {
      await setDoc(doc(db, "households", workspaceId, "checklist", "current"), {
        items: [],
        name: household.data().name || "Deleted shared checklist",
        deleted: true,
        deletedAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
        schemaVersion: 1
      });
    } else {
      await runTransaction(db, async transaction => {
        const [freshHousehold, freshMembership] = await Promise.all([
          transaction.get(householdRef),
          transaction.get(doc(db, "households", workspaceId, "members", uid))
        ]);
        if (!freshMembership.exists()) return;
        if (freshHousehold.exists() && Number.isInteger(freshHousehold.data().memberCount)) {
          transaction.update(householdRef, { memberCount: Math.max(1, freshHousehold.data().memberCount - 1) });
        }
        transaction.delete(doc(db, "households", workspaceId, "members", uid));
      });
    }
  }

  // Remove the user's personal checklist documents and private tab indexes.
  const [personalDocs, workspaceDocs] = await Promise.all([
    getDocs(collection(db, "users", uid, "checklist")),
    getDocs(collection(db, "users", uid, "workspaces"))
  ]);
  for (const snapshot of [...personalDocs.docs, ...workspaceDocs.docs]) {
    await deleteDoc(snapshot.ref);
  }
}

$("deleteAccount").addEventListener("click", async () => {
  const user = currentUser;
  if (!user) return;
  const confirmed = window.confirm(
    "Permanently delete this account? Your personal cloud checklists will be deleted. Shared checklists you own will be deleted for everyone; shared checklists you joined will remain for the other members. This cannot be undone."
  );
  if (!confirmed) return;

  try {
    status("Verifying your identity…");
    if (!await reauthenticateForDeletion(user)) {
      status("Account deletion cancelled.");
      return;
    }

    status("Removing your saved checklist data…");
    await removeAccountData(user);
    await deleteUser(user);
    status("Your account has been deleted. Redirecting…");
    location.href = "./index.html";
  } catch (error) {
    const message = error.code === "auth/requires-recent-login"
      ? "Firebase requires a fresh sign-in before deleting this account. Sign out, sign in again, and retry."
      : error.message;
    status("Account deletion did not finish: " + message, true);
  }
});
