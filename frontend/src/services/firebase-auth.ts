import {
  createUserWithEmailAndPassword,
  deleteUser,
  reload,
  sendEmailVerification,
  signInWithEmailAndPassword,
  signOut,
  updateProfile,
  type User
} from "firebase/auth";
import { firebaseAuth } from "./firebaseAuth";

export { firebaseAuth, reload, sendEmailVerification, signOut };

export async function createFirebaseAccount(email: string, password: string, displayName: string) {
  const credential = await createUserWithEmailAndPassword(firebaseAuth, email.trim().toLowerCase(), password);
  await updateProfile(credential.user, { displayName });
  return credential.user;
}

export async function signInFirebaseAccount(email: string, password: string) {
  const credential = await signInWithEmailAndPassword(firebaseAuth, email.trim().toLowerCase(), password);
  return credential.user;
}

export async function removeFirebaseAccount(user: User) {
  await deleteUser(user);
}

export function getFirebaseAuthError(error: unknown): string {
  if (!(error instanceof Error)) return "Firebase sign-in failed. Please try again.";
  const code = "code" in error && typeof error.code === "string" ? error.code : "";
  const messages: Record<string, string> = {
    "auth/configuration-not-found": "Firebase Authentication is not configured for this project. In Firebase Console, open Authentication and finish setup, then enable Email/Password under Sign-in method.",
    "auth/email-already-in-use": "An account already uses this email. Sign in instead.",
    "auth/invalid-credential": "The email or password is incorrect.",
    "auth/invalid-email": "Enter a valid email address.",
    "auth/network-request-failed": "Could not reach Firebase. Check your internet connection.",
    "auth/too-many-requests": "Too many attempts. Please wait a while and try again.",
    "auth/user-disabled": "This account has been disabled.",
    "auth/user-not-found": "Firebase account not found.",
    "auth/weak-password": "Choose a stronger password."
  };
  return messages[code] ?? error.message;
}
