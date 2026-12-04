import { initializeApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithPopup,
  signOut,
  type User,
} from 'firebase/auth';
import firebaseConfig from '../../firebase-applet-config.json';

const app = initializeApp(firebaseConfig);
export const auth = getAuth(app);
export const googleAuthProvider = new GoogleAuthProvider();

// Keep Firebase ID token strictly in memory (never in localStorage)
let memoryIdToken: string | null = null;

export function setMemoryIdToken(token: string | null) {
  memoryIdToken = token;
}

export async function getActiveIdToken(): Promise<string | null> {
  const user = auth.currentUser;
  if (!user) {
    memoryIdToken = null;
    return null;
  }
  const fresh = await user.getIdToken();
  memoryIdToken = fresh;
  return fresh;
}

export function getCachedMemoryIdToken(): string | null {
  return memoryIdToken;
}

export async function signInWithGoogle(): Promise<User> {
  const cred = await signInWithPopup(auth, googleAuthProvider);
  memoryIdToken = await cred.user.getIdToken();
  return cred.user;
}

export async function signOutUser(): Promise<void> {
  memoryIdToken = null;
  await signOut(auth);
}

export { onAuthStateChanged, type User };

export async function authFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const token = await getActiveIdToken();
  const headers = new Headers(init.headers || {});
  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }
  return fetch(input, {
    ...init,
    headers,
  });
}
