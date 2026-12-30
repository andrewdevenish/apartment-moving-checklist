/*
 * Firebase connection setup.
 *
 * This file is the single place where the browser SDKs are imported and the
 * project is initialized. Checklist data and sync behaviour are coordinated
 * in app.js so they can use the same application state.
 */

import { initializeApp } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js";
import {
  getAuth,
  onAuthStateChanged,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  GoogleAuthProvider,
  signInWithPopup,
  linkWithPopup,
  linkWithCredential,
  signOut,
  sendPasswordResetEmail,
  unlink,
  reauthenticateWithCredential,
  reauthenticateWithPopup,
  EmailAuthProvider,
  deleteUser
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import {
  getFirestore,
  doc,
  collection,
  getDocs,
  getDoc,
  setDoc,
  deleteDoc,
  onSnapshot,
  runTransaction,
  serverTimestamp,
  increment,
  writeBatch
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";

// Vercel preview deployments are isolated sandboxes; GitHub Pages is production.
export const PREVIEW_MODE = location.hostname.endsWith(".vercel.app");

// Firebase's web app configuration is public client configuration, not an admin key.
const firebaseConfig = {
  apiKey: "AIzaSyAgGv4r9XbKZCBD0ugze9nFRdUqFG8hC6Y",
  authDomain: "apartment-moving-checklist.firebaseapp.com",
  projectId: "apartment-moving-checklist",
  storageBucket: "apartment-moving-checklist.firebasestorage.app",
  messagingSenderId: "391688130612",
  appId: "1:391688130612:web:62ab6a6b062f94f10e7a61"
};

const firebaseApp = initializeApp(firebaseConfig);

export const auth = getAuth(firebaseApp);
export const db = getFirestore(firebaseApp);

// Re-export only the SDK functions used by the application.
export {
  onAuthStateChanged,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  GoogleAuthProvider,
  signInWithPopup,
  linkWithPopup,
  linkWithCredential,
  signOut,
  sendPasswordResetEmail,
  unlink,
  reauthenticateWithCredential,
  reauthenticateWithPopup,
  EmailAuthProvider,
  deleteUser,
  doc,
  collection,
  getDocs,
  getDoc,
  setDoc,
  deleteDoc,
  onSnapshot,
  runTransaction,
  serverTimestamp,
  increment,
  writeBatch
};
