import { getApp, getApps, initializeApp } from "firebase/app";

const firebaseConfig = {
  apiKey: "AIzaSyCVyLmmYYOF_-zZuwgTKhWB0gGPADN_5SU",
  authDomain: "vyzu-531b3.firebaseapp.com",
  projectId: "vyzu-531b3",
  storageBucket: "vyzu-531b3.firebasestorage.app",
  messagingSenderId: "1098396510010",
  appId: "1:1098396510010:web:3ca9ff9acf62d14d7bd203",
  measurementId: "G-8ET7S4R169"
};

export const firebaseApp = getApps().length ? getApp() : initializeApp(firebaseConfig);
