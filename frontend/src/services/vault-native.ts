import AsyncStorage from "@react-native-async-storage/async-storage";
import * as SecureStore from "expo-secure-store";
import { Platform } from "react-native";
import {
  configureVaultStorage,
  createFileVaultAdapter,
  createKeyedVaultAdapter,
  type VaultFileSystem
} from "./local-vault";

/**
 * Native (Expo) vault wiring.
 *
 * Records are AES-GCM ciphertext envelopes and the device key lives in the
 * OS-backed `expo-secure-store`. To move records to the app's private document
 * directory once `expo-file-system` is installed, call:
 *
 *   configureNativeFileVault(FileSystem.documentDirectory, {
 *     readFile: (uri) => FileSystem.readAsStringAsync(uri).catch(() => null),
 *     writeFile: (uri, contents) => FileSystem.writeAsStringAsync(uri, contents),
 *     deleteFile: (uri) => FileSystem.deleteAsync(uri, { idempotent: true })
 *   });
 */
if (Platform.OS !== "web") {
  configureVaultStorage(
    createKeyedVaultAdapter({
      name: "native-async-storage+secure-store",
      getItem: (key) => AsyncStorage.getItem(key),
      setItem: (key, value) => AsyncStorage.setItem(key, value),
      removeItem: (key) => AsyncStorage.removeItem(key),
      secureStore: SecureStore
    })
  );
}

/** Swaps native record storage to `expo-file-system` (`documentDirectory`) + SecureStore key. */
export function configureNativeFileVault(directory: string, fileSystem: VaultFileSystem): void {
  configureVaultStorage(
    createFileVaultAdapter({
      directory,
      fileSystem,
      secureStore: SecureStore
    })
  );
}
