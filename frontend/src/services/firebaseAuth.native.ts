import AsyncStorage from "@react-native-async-storage/async-storage";
import { getReactNativePersistence } from "@firebase/auth";
import { FirebaseError } from "firebase/app";
import { getAuth, initializeAuth } from "firebase/auth";
import { firebaseApp } from "./firebase";

function createAuth() {
  try {
    return initializeAuth(firebaseApp, {
      persistence: getReactNativePersistence(AsyncStorage)
    });
  } catch (error) {
    if (error instanceof FirebaseError && error.code === "auth/already-initialized") {
      return getAuth(firebaseApp);
    }
    throw error;
  }
}

export const firebaseAuth = createAuth();
