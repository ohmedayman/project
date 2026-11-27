const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const DB_FILE = path.join(__dirname, "data.json");

let firebaseApp = null;
let firestore = null;
let firebaseAuth = null;
let usersCollection = null;
let requestsCollection = null;
let sessionsCollection = null;
let storageBucket = null;
let activeProjectId = null;
let initialized = false;

function normalizeEmail(email) {
  return String(email || "").trim().toLowerCase();
}

function initialAdminEmail() {
  return normalizeEmail(process.env.INITIAL_ADMIN_EMAIL);
}

function parseServiceAccount(rawValue) {
  const raw = String(rawValue || "").trim();
  if (!raw) return null;

  const candidates = [raw];
  if ((raw.startsWith("'") && raw.endsWith("'")) || (raw.startsWith('"') && raw.endsWith('"'))) {
    candidates.push(raw.slice(1, -1).trim());
  }
  if (!raw.startsWith("{")) {
    try {
      candidates.push(Buffer.from(raw, "base64").toString("utf8").trim());
    } catch (_) {}
  }

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === "object") {
        if (typeof parsed.private_key === "string") {
          parsed.private_key = parsed.private_key.replace(/\\n/g, "\n");
        }
        return parsed;
      }
    } catch (_) {}
  }
  throw new Error("FIREBASE_SERVICE_ACCOUNT_JSON must contain valid JSON");
}

function normalizeBucketName(value) {
  return String(value || "")
    .trim()
    .replace(/^gs:\/\//i, "")
    .replace(/\/+$/, "");
}

function readLocalWebConfigFile() {
  try {
    const parsed = require("./firebase-web-config.json");
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch (_) {
    return {};
  }
}

function getPublicFirebaseConfig() {
  let envWebConfig = {};
  if (process.env.FIREBASE_WEB_CONFIG_JSON) {
    try {
      const parsed = JSON.parse(process.env.FIREBASE_WEB_CONFIG_JSON);
      if (parsed && typeof parsed === "object") envWebConfig = parsed;
    } catch (_) {}
  }

  const fileWebConfig = readLocalWebConfigFile();
  const projectId = String(
    envWebConfig.projectId ||
    process.env.FIREBASE_PROJECT_ID ||
    process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID ||
    activeProjectId ||
    fileWebConfig.projectId ||
    ""
  ).trim();

  const apiKey = String(
    envWebConfig.apiKey ||
    process.env.FIREBASE_API_KEY ||
    process.env.FIREBASE_WEB_API_KEY ||
    process.env.NEXT_PUBLIC_FIREBASE_API_KEY ||
    fileWebConfig.apiKey ||
    ""
  ).trim();

  const authDomain = String(
    envWebConfig.authDomain ||
    process.env.FIREBASE_AUTH_DOMAIN ||
    process.env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN ||
    fileWebConfig.authDomain ||
    (projectId ? `${projectId}.firebaseapp.com` : "")
  ).trim();

  const storageBucketVal = normalizeBucketName(
    envWebConfig.storageBucket ||
    process.env.FIREBASE_STORAGE_BUCKET ||
    process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET ||
    fileWebConfig.storageBucket ||
    ""
  );

  const messagingSenderId = String(
    envWebConfig.messagingSenderId ||
    process.env.FIREBASE_MESSAGING_SENDER_ID ||
    process.env.NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID ||
    fileWebConfig.messagingSenderId ||
    ""
  ).trim();

  const appId = String(
    envWebConfig.appId ||
    process.env.FIREBASE_APP_ID ||
    process.env.NEXT_PUBLIC_FIREBASE_APP_ID ||
    fileWebConfig.appId ||
    ""
  ).trim();

  const missing = [];
  if (!apiKey) missing.push("FIREBASE_API_KEY");
  if (!projectId) missing.push("FIREBASE_PROJECT_ID");
  if (!authDomain) missing.push("FIREBASE_AUTH_DOMAIN");

  const config = {
    apiKey,
    authDomain,
    projectId,
    ...(storageBucketVal ? { storageBucket: storageBucketVal } : {}),
    ...(messagingSenderId ? { messagingSenderId } : {}),
    ...(appId ? { appId } : {})
  };

  return {
    configured: missing.length === 0,
    missing,
    config: missing.length === 0 ? config : null
  };
}

async function commitBatches(operations) {
  for (let offset = 0; offset < operations.length; offset += 450) {
    const batch = firestore.batch();
    operations.slice(offset, offset + 450).forEach(op => op(batch));
    await batch.commit();
  }
}

async function init() {
  if (initialized) return;

  const hasServiceAccount = Boolean(
    String(process.env.FIREBASE_SERVICE_ACCOUNT_JSON || "").trim() ||
    String(process.env.GOOGLE_APPLICATION_CREDENTIALS || "").trim()
  );

  if (!hasServiceAccount) {
    throw new Error("يلزم ضبط FIREBASE_SERVICE_ACCOUNT_JSON أو GOOGLE_APPLICATION_CREDENTIALS للاتصال بـ Firebase");
  }

  const { initializeApp, getApps, cert, applicationDefault } = require("firebase-admin/app");
  const { getFirestore } = require("firebase-admin/firestore");
  const { getAuth } = require("firebase-admin/auth");
  const { getStorage } = require("firebase-admin/storage");

  let serviceAccount = null;
  if (String(process.env.FIREBASE_SERVICE_ACCOUNT_JSON || "").trim()) {
    serviceAccount = parseServiceAccount(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
  }

  const projectId = String(
    process.env.FIREBASE_PROJECT_ID ||
    serviceAccount?.project_id ||
    "prof-c7036"
  ).trim();

  if (!getApps().length) {
    if (serviceAccount) {
      initializeApp({
        credential: cert(serviceAccount),
        projectId
      });
    } else {
      initializeApp({
        credential: applicationDefault(),
        projectId
      });
    }
  }

  firebaseApp = getApps()[0];
  activeProjectId = projectId;
  firestore = getFirestore(firebaseApp);
  firebaseAuth = getAuth(firebaseApp);
  usersCollection = firestore.collection("veyroai_users");
  requestsCollection = firestore.collection("veyroai_requests");
  sessionsCollection = firestore.collection("veyroai_sessions");

  const webInfo = getPublicFirebaseConfig();
  const bucketName = normalizeBucketName(
    process.env.FIREBASE_STORAGE_BUCKET ||
    webInfo.config?.storageBucket ||
    ""
  );
  if (bucketName) {
    const candidateBucket = getStorage(firebaseApp).bucket(bucketName);
    try {
      const [exists] = await candidateBucket.exists();
      storageBucket = exists ? candidateBucket : null;
    } catch (_) {
      storageBucket = null;
    }
  }

  let usersSnapshot;
  let requestsSnapshot;
  try {
    [usersSnapshot, requestsSnapshot] = await Promise.all([
      usersCollection.limit(1).get(),
      requestsCollection.limit(1).get()
    ]);
  } catch (err) {
    initialized = false;
    usersCollection = null;
    requestsCollection = null;
    sessionsCollection = null;
    const msg = String(err?.message || "");
    if (err?.code === 7 || msg.includes("PERMISSION_DENIED") || msg.includes("firestore.googleapis.com")) {
      throw new Error(`خدمة Cloud Firestore غير مفعلة بعد في مشروع Firebase (${projectId}). افتح Firebase Console → Build → Firestore Database وأنشئ قاعدة البيانات.`);
    }
    if (err?.code === 5 || msg.includes("NOT_FOUND")) {
      throw new Error(`قاعدة بيانات Firestore غير موجودة بعد في مشروع (${projectId}). أنشئها من Firebase Console → Firestore Database.`);
    }
    throw err;
  }

  if (usersSnapshot.empty && requestsSnapshot.empty &&
      process.env.FIREBASE_MIGRATE_LOCAL_DATA === "true" &&
      fs.existsSync(DB_FILE)) {
    const localData = JSON.parse(fs.readFileSync(DB_FILE, "utf8"));
    const operations = [];
    for (const u of (localData.users || [])) {
      const migratedUser = {
        id: String(u.id),
        name: String(u.name || "مستخدم"),
        email: normalizeEmail(u.email),
        role: u.role === "admin" ? "admin" : "worker",
        active: u.active !== false,
        authLinked: false,
        isPrimaryAdmin: u.id === "admin-1",
        createdAt: u.createdAt || new Date().toISOString(),
        updatedAt: new Date().toISOString()
      };
      operations.push(batch => batch.set(usersCollection.doc(migratedUser.id), migratedUser));
    }
    for (const r of (localData.requests || [])) {
      const migratedReq = {
        ...r,
        id: String(r.id)
      };
      operations.push(batch => batch.set(requestsCollection.doc(migratedReq.id), migratedReq));
    }
    if (operations.length) await commitBatches(operations);
  }

  await ensureInitialAdmin();
  initialized = true;
  console.log(`Firebase Auth & Firestore connected (${projectId})`);
}

async function ensureInitialAdmin() {
  const adminEmail = initialAdminEmail();
  const adminPassword = String(process.env.INITIAL_ADMIN_PASSWORD || "");
  if (!adminEmail || !firebaseAuth) return;

  let fbUser = await getAuthUserByEmail(adminEmail);
  if (!fbUser && adminPassword.length >= 6) {
    fbUser = await firebaseAuth.createUser({
      email: adminEmail,
      password: adminPassword,
      displayName: "مدير النظام",
      emailVerified: true,
      disabled: false
    });
  }
  if (fbUser) {
    await syncSingleAuthUser(fbUser, { forceRole: "admin", isPrimaryAdmin: true });
  }
}

async function getAuthUserByEmail(email) {
  if (!firebaseAuth) throw new Error("Firebase Auth غير مهيأ");
  try {
    return await firebaseAuth.getUserByEmail(normalizeEmail(email));
  } catch (err) {
    if (err && err.code === "auth/user-not-found") return null;
    throw err;
  }
}

async function getAuthUser(uid) {
  if (!firebaseAuth) throw new Error("Firebase Auth غير مهيأ");
  try {
    return await firebaseAuth.getUser(uid);
  } catch (err) {
    if (err && err.code === "auth/user-not-found") return null;
    throw err;
  }
}

async function verifyFirebaseIdToken(idToken) {
  if (!firebaseAuth) throw new Error("Firebase Auth غير مهيأ");
  return await firebaseAuth.verifyIdToken(idToken, true);
}

async function findFirestoreUserForAuthUser(fbUser) {
  const email = normalizeEmail(fbUser.email);
  const byAuthUid = await usersCollection.where("authUid", "==", fbUser.uid).limit(1).get();
  if (!byAuthUid.empty) return byAuthUid.docs[0].data();

  const byDocId = await usersCollection.doc(fbUser.uid).get();
  if (byDocId.exists) return byDocId.data();

  if (email) {
    const byEmail = await usersCollection.where("email", "==", email).limit(1).get();
    if (!byEmail.empty) return byEmail.docs[0].data();
  }
  return null;
}

function resolveUserRole(fbUser, existingDoc, forceRole) {
  const email = normalizeEmail(fbUser.email);
  if (forceRole) return forceRole;
  if (initialAdminEmail() && email === initialAdminEmail()) return "admin";
  if (existingDoc && (existingDoc.role === "admin" || existingDoc.role === "worker")) {
    return existingDoc.role;
  }
  if (fbUser.customClaims && (fbUser.customClaims.role === "admin" || fbUser.customClaims.admin === true)) {
    return "admin";
  }
  return "worker";
}

function buildSyncedUserDoc(fbUser, existingDoc, options = {}) {
  const email = normalizeEmail(fbUser.email);
  const role = resolveUserRole(fbUser, existingDoc, options.forceRole);
  const isInitial = Boolean(initialAdminEmail() && email === initialAdminEmail());
  const existingName = existingDoc?.name && !existingDoc.name.includes("????") ? existingDoc.name : "";
  const displayName = existingName || fbUser.displayName || email.split("@")[0] || "مستخدم";

  return {
    id: existingDoc?.id ? String(existingDoc.id) : fbUser.uid,
    authUid: fbUser.uid,
    name: displayName,
    email,
    role,
    active: !fbUser.disabled,
    authLinked: true,
    isPrimaryAdmin: Boolean(options.isPrimaryAdmin || existingDoc?.isPrimaryAdmin || existingDoc?.id === "admin-1" || isInitial),
    createdAt: existingDoc?.createdAt || fbUser.metadata?.creationTime || new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };
}

async function syncSingleAuthUser(fbUser, options = {}) {
  if (!usersCollection || !firebaseAuth) throw new Error("Firebase غير متصل");
  const existingDoc = options.existingDoc !== undefined
    ? options.existingDoc
    : await findFirestoreUserForAuthUser(fbUser);

  const synced = buildSyncedUserDoc(fbUser, existingDoc, options);
  const needsWrite = !existingDoc ||
    existingDoc.authUid !== synced.authUid ||
    normalizeEmail(existingDoc.email) !== synced.email ||
    existingDoc.active !== synced.active ||
    existingDoc.role !== synced.role ||
    existingDoc.authLinked !== true ||
    existingDoc.isPrimaryAdmin !== synced.isPrimaryAdmin ||
    existingDoc.name !== synced.name;

  if (needsWrite) {
    await usersCollection.doc(synced.id).set(synced, { merge: true });
  }

  const currentClaimRole = fbUser.customClaims?.role;
  if (currentClaimRole !== synced.role) {
    try {
      await firebaseAuth.setCustomUserClaims(fbUser.uid, {
        ...(fbUser.customClaims || {}),
        role: synced.role
      });
    } catch (_) {}
  }
  return needsWrite ? synced : { ...existingDoc, ...synced, updatedAt: existingDoc.updatedAt || synced.updatedAt };
}

async function listAllFirebaseAuthUsers() {
  if (!firebaseAuth) throw new Error("Firebase Auth غير مهيأ");
  const users = [];
  let nextPageToken;
  do {
    const page = await firebaseAuth.listUsers(1000, nextPageToken);
    users.push(...page.users);
    nextPageToken = page.pageToken;
  } while (nextPageToken);
  return users;
}

async function syncUsersFromFirebaseAuth() {
  if (!usersCollection || !firebaseAuth) throw new Error("Firebase غير متصل");

  const [fbUsers, usersSnapshot] = await Promise.all([
    listAllFirebaseAuthUsers(),
    usersCollection.get()
  ]);

  const existingDocs = usersSnapshot.docs.map(doc => doc.data());
  const byAuthUid = new Map();
  const byId = new Map();
  const byEmail = new Map();

  for (const doc of existingDocs) {
    if (doc.authUid) byAuthUid.set(doc.authUid, doc);
    if (doc.id) byId.set(String(doc.id), doc);
    if (doc.email) byEmail.set(normalizeEmail(doc.email), doc);
  }

  const syncedIds = new Set();
  const operations = [];
  const resultUsers = [];

  for (const fbUser of fbUsers) {
    const email = normalizeEmail(fbUser.email);
    if (!email) continue;

    const existingDoc = byAuthUid.get(fbUser.uid) || byId.get(fbUser.uid) || byEmail.get(email) || null;
    const synced = buildSyncedUserDoc(fbUser, existingDoc);
    syncedIds.add(synced.id);

    const needsWrite = !existingDoc ||
      existingDoc.authUid !== synced.authUid ||
      normalizeEmail(existingDoc.email) !== synced.email ||
      existingDoc.active !== synced.active ||
      existingDoc.role !== synced.role ||
      existingDoc.authLinked !== true ||
      existingDoc.isPrimaryAdmin !== synced.isPrimaryAdmin ||
      existingDoc.name !== synced.name;

    if (needsWrite) {
      operations.push(batch => batch.set(usersCollection.doc(synced.id), synced, { merge: true }));
    }
    if (fbUser.customClaims?.role !== synced.role) {
      firebaseAuth.setCustomUserClaims(fbUser.uid, {
        ...(fbUser.customClaims || {}),
        role: synced.role
      }).catch(() => {});
    }

    resultUsers.push(synced);
  }

  for (const doc of existingDocs) {
    const id = String(doc.id);
    if (syncedIds.has(id)) continue;
    const unlinked = {
      ...doc,
      id,
      email: normalizeEmail(doc.email),
      authLinked: false,
      active: false,
      updatedAt: new Date().toISOString()
    };
    if (doc.authLinked !== false || doc.active !== false) {
      operations.push(batch => batch.set(usersCollection.doc(id), { authLinked: false, active: false, updatedAt: unlinked.updatedAt }, { merge: true }));
    }
    resultUsers.push(unlinked);
  }

  if (operations.length) {
    await commitBatches(operations);
  }

  return resultUsers.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
}

async function createFirebaseUser({ name, email, password, role }) {
  if (!usersCollection || !firebaseAuth) throw new Error("Firebase غير متصل");
  const normalizedEmail = normalizeEmail(email);
  const safeRole = role === "admin" ? "admin" : "worker";

  const fbUser = await firebaseAuth.createUser({
    email: normalizedEmail,
    password: String(password),
    displayName: String(name).trim(),
    disabled: false
  });

  await firebaseAuth.setCustomUserClaims(fbUser.uid, { role: safeRole });

  const existingByEmail = await getUserByEmail(normalizedEmail);
  const userDoc = {
    id: existingByEmail?.id || fbUser.uid,
    authUid: fbUser.uid,
    name: String(name).trim(),
    email: normalizedEmail,
    role: safeRole,
    active: true,
    authLinked: true,
    isPrimaryAdmin: Boolean(existingByEmail?.isPrimaryAdmin || (initialAdminEmail() && normalizedEmail === initialAdminEmail())),
    createdAt: existingByEmail?.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };

  await usersCollection.doc(userDoc.id).set(userDoc, { merge: true });
  return userDoc;
}

async function getUserById(id) {
  if (!usersCollection) throw new Error("Firebase غير متصل");
  const doc = await usersCollection.doc(String(id)).get();
  return doc.exists ? doc.data() : null;
}

async function getUserByEmail(email) {
  if (!usersCollection) throw new Error("Firebase غير متصل");
  const snap = await usersCollection.where("email", "==", normalizeEmail(email)).limit(1).get();
  return snap.empty ? null : snap.docs[0].data();
}

async function updateUserActiveState(user, active) {
  if (!usersCollection || !firebaseAuth) throw new Error("Firebase غير متصل");
  const uid = user.authUid || user.id;
  const authUser = await getAuthUser(uid);
  if (!authUser) {
    throw new Error("هذا الحساب غير مربوط بحساب Firebase Authentication");
  }
  await firebaseAuth.updateUser(uid, { disabled: !active });
  if (!active) {
    await firebaseAuth.revokeRefreshTokens(uid);
  }
  const updatedAt = new Date().toISOString();
  await usersCollection.doc(String(user.id)).set({ active, authLinked: true, updatedAt }, { merge: true });
  return { ...user, active, authLinked: true, updatedAt };
}

async function updateUserRoleState(user, role) {
  if (!usersCollection || !firebaseAuth) throw new Error("Firebase غير متصل");
  const safeRole = role === "admin" ? "admin" : "worker";
  const uid = user.authUid || user.id;
  const authUser = await getAuthUser(uid);
  if (authUser) {
    await firebaseAuth.setCustomUserClaims(uid, {
      ...(authUser.customClaims || {}),
      role: safeRole
    });
  }
  const updatedAt = new Date().toISOString();
  await usersCollection.doc(String(user.id)).set({ role: safeRole, updatedAt }, { merge: true });
  return { ...user, role: safeRole, updatedAt };
}

async function listRequests() {
  if (!requestsCollection) throw new Error("Firebase غير متصل");
  const snap = await requestsCollection.get();
  return snap.docs
    .map(doc => doc.data())
    .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
}

async function listRequestsForWorker(user) {
  if (!requestsCollection) throw new Error("Firebase غير متصل");
  const ids = [...new Set([user.id, user.authUid].filter(Boolean).map(String))];
  const queries = [];
  if (ids.length) {
    queries.push(requestsCollection.where("workerId", "in", ids.slice(0, 30)).get());
  }
  if (user.email) {
    queries.push(requestsCollection.where("workerEmail", "==", normalizeEmail(user.email)).get());
  }
  const snapshots = await Promise.all(queries);
  const byId = new Map();
  for (const snap of snapshots) {
    for (const doc of snap.docs) {
      byId.set(doc.id, doc.data());
    }
  }
  return [...byId.values()].sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
}

async function getRequestById(id) {
  if (!requestsCollection) throw new Error("Firebase غير متصل");
  const doc = await requestsCollection.doc(String(id)).get();
  return doc.exists ? doc.data() : null;
}

async function createRequest(request) {
  if (!requestsCollection) throw new Error("Firebase غير متصل");
  await requestsCollection.doc(String(request.id)).set(request);
  return request;
}

async function updateRequestStatus(id, status) {
  if (!requestsCollection) throw new Error("Firebase غير متصل");
  const ref = requestsCollection.doc(String(id));
  const doc = await ref.get();
  if (!doc.exists) return null;
  const updatedAt = new Date().toISOString();
  await ref.update({ status, updatedAt });
  return { ...doc.data(), status, updatedAt };
}

async function saveSession(id, user, expiresAt) {
  if (!sessionsCollection) return;
  await sessionsCollection.doc(id).set({
    userId: user.id,
    authUid: user.authUid || user.id,
    email: normalizeEmail(user.email),
    user,
    expiresAt
  });
}

async function readSession(id) {
  if (!sessionsCollection || !id) return null;
  const ref = sessionsCollection.doc(id);
  const snapshot = await ref.get();
  if (!snapshot.exists) return null;
  const value = snapshot.data();
  if (!value || Date.parse(value.expiresAt) <= Date.now()) {
    await ref.delete().catch(() => {});
    return null;
  }
  return value.user || null;
}

async function deleteSession(id) {
  if (sessionsCollection && id) {
    await sessionsCollection.doc(id).delete().catch(() => {});
  }
}

function uploadFile(stream, options) {
  if (!storageBucket) throw new Error("يلزم إعداد FIREBASE_STORAGE_BUCKET لرفع الملفات");
  const storagePath = `veyroai/requests/${options.userId}/${options.requestId}/${crypto.randomBytes(12).toString("hex")}-${options.name}`;
  const file = storageBucket.file(storagePath);
  return new Promise((resolve, reject) => {
    const output = file.createWriteStream({
      resumable: true,
      metadata: {
        contentType: options.type || "application/octet-stream",
        metadata: { originalName: options.relativePath || options.name }
      }
    });
    output.on("error", reject);
    output.on("finish", () => resolve({
      name: options.name,
      relativePath: options.relativePath || options.name,
      storedName: storagePath,
      type: options.type || "application/octet-stream",
      size: options.size || 0,
      provider: "firebase"
    }));
    stream.on("error", reject);
    stream.pipe(output);
  });
}

async function createUploadTarget(options) {
  if (!storageBucket) throw new Error("يلزم إعداد FIREBASE_STORAGE_BUCKET لرفع الملفات");
  const safeName = String(options.name || "attachment")
    .replace(/[\/\\]/g, "_")
    .replace(/[^a-zA-Z0-9._\u0600-\u06FF-]/g, "_")
    .slice(0, 180);
  const storagePath = `veyroai/requests/${options.userId}/${options.requestId}/${crypto.randomBytes(12).toString("hex")}-${safeName}`;
  const contentType = options.type || "application/octet-stream";
  const [uploadUrl] = await storageBucket.file(storagePath).getSignedUrl({
    action: "write",
    expires: Date.now() + 15 * 60 * 1000,
    version: "v4",
    contentType
  });
  return {
    name: safeName,
    relativePath: String(options.relativePath || options.name || safeName).slice(0, 1000),
    storedName: storagePath,
    type: contentType,
    size: Number(options.size) || 0,
    provider: "firebase",
    uploadUrl
  };
}

async function verifyUploadedFile(storagePath) {
  if (!storageBucket) throw new Error("يلزم إعداد FIREBASE_STORAGE_BUCKET لرفع الملفات");
  const file = storageBucket.file(storagePath);
  const [exists] = await file.exists();
  if (!exists) return null;
  const [metadata] = await file.getMetadata();
  return {
    size: Number(metadata.size) || 0,
    type: metadata.contentType || "application/octet-stream"
  };
}

async function getFileDownloadUrl(storagePath) {
  if (!storageBucket) throw new Error("يلزم إعداد FIREBASE_STORAGE_BUCKET لتنزيل الملفات");
  const [url] = await storageBucket.file(storagePath).getSignedUrl({
    action: "read",
    expires: Date.now() + 5 * 60 * 1000
  });
  return url;
}

async function deleteFile(storagePath) {
  if (!storageBucket || !storagePath) return;
  await storageBucket.file(storagePath).delete({ ignoreNotFound: true });
}

module.exports = {
  init,
  getPublicFirebaseConfig,
  verifyFirebaseIdToken,
  getAuthUser,
  getAuthUserByEmail,
  syncSingleAuthUser,
  syncUsersFromFirebaseAuth,
  createFirebaseUser,
  getUserById,
  getUserByEmail,
  updateUserActiveState,
  updateUserRoleState,
  listRequests,
  listRequestsForWorker,
  getRequestById,
  createRequest,
  updateRequestStatus,
  saveSession,
  readSession,
  deleteSession,
  uploadFile,
  createUploadTarget,
  verifyUploadedFile,
  getFileDownloadUrl,
  deleteFile,
  isFirebase: () => initialized,
  hasStorage: () => Boolean(storageBucket),
  projectId: () => activeProjectId,
  provider: () => initialized ? "Firebase Auth + Firestore" + (storageBucket ? " + Storage" : "") : "غير متصل بـ Firebase"
};
