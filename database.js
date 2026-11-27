const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const DB_FILE = path.join(__dirname, "data.json");

function hash(password) {
  return crypto.createHash("sha256").update(password).digest("hex");
}

function initialData() {
  const adminEmail = process.env.INITIAL_ADMIN_EMAIL;
  const adminPassword = process.env.INITIAL_ADMIN_PASSWORD;
  if (!adminEmail || !adminPassword) {
    throw new Error("Set INITIAL_ADMIN_EMAIL and INITIAL_ADMIN_PASSWORD before initializing an empty database");
  }
  return {
    users: [{
      id: "admin-1",
      name: "مدير النظام",
      email: adminEmail.trim().toLowerCase(),
      password: hash(adminPassword),
      role: "admin",
      active: true,
      createdAt: new Date().toISOString()
    }],
    requests: []
  };
}

let firestore = null;
let usersCollection = null;
let requestsCollection = null;
let sessionsCollection = null;
let storageBucket = null;

async function init() {
  if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON || process.env.GOOGLE_APPLICATION_CREDENTIALS) {
    const { initializeApp, getApps, cert, applicationDefault } = require("firebase-admin/app");
    const { getFirestore } = require("firebase-admin/firestore");
    const { getStorage } = require("firebase-admin/storage");
    const projectId = process.env.FIREBASE_PROJECT_ID || "prof-c7036";
    if (!getApps().length) {
      if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
        let serviceAccount;
        try {
          serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
        } catch (_) {
          throw new Error("FIREBASE_SERVICE_ACCOUNT_JSON must contain valid JSON");
        }
        if (serviceAccount.private_key) {
          serviceAccount.private_key = serviceAccount.private_key.replace(/\\n/g, "\n");
        }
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
    const app = getApps()[0];
    firestore = getFirestore(app);
    usersCollection = firestore.collection("veyroai_users");
    requestsCollection = firestore.collection("veyroai_requests");
    sessionsCollection = firestore.collection("veyroai_sessions");
    if (!process.env.FIREBASE_STORAGE_BUCKET) {
      throw new Error("FIREBASE_STORAGE_BUCKET is required when Firebase is enabled");
    }
    storageBucket = getStorage(app).bucket(process.env.FIREBASE_STORAGE_BUCKET);
    const [usersSnapshot, requestsSnapshot] = await Promise.all([
      usersCollection.limit(1).get(),
      requestsCollection.limit(1).get()
    ]);
    if (usersSnapshot.empty && requestsSnapshot.empty) {
      if (process.env.NODE_ENV === "production" &&
          process.env.FIREBASE_MIGRATE_LOCAL_DATA !== "true" &&
          (!process.env.INITIAL_ADMIN_EMAIL || !process.env.INITIAL_ADMIN_PASSWORD)) {
        throw new Error("Set INITIAL_ADMIN_EMAIL and INITIAL_ADMIN_PASSWORD before first production startup");
      }
      const localData = process.env.FIREBASE_MIGRATE_LOCAL_DATA === "true" && fs.existsSync(DB_FILE)
        ? JSON.parse(fs.readFileSync(DB_FILE, "utf8"))
        : initialData();
      await writeFirestoreCollection(usersCollection, localData.users || []);
      await writeFirestoreCollection(requestsCollection, localData.requests || []);
    }
    console.log(`Firebase Firestore connected (${projectId})`);
    return;
  }

  if (process.env.NODE_ENV === "production") {
    throw new Error("Firebase credentials are required in production");
  }
}

async function readDb() {
  if (usersCollection) {
    const [usersSnapshot, requestsSnapshot] = await Promise.all([
      usersCollection.get(),
      requestsCollection.get()
    ]);
    return {
      users: usersSnapshot.docs.map(doc => doc.data()),
      requests: requestsSnapshot.docs.map(doc => doc.data())
    };
  }
  if (!fs.existsSync(DB_FILE)) fs.writeFileSync(DB_FILE, JSON.stringify(initialData(), null, 2), "utf8");
  return JSON.parse(fs.readFileSync(DB_FILE, "utf8"));
}

async function writeDb(db) {
  if (usersCollection) {
    await writeFirestoreCollection(usersCollection, db.users || []);
    await writeFirestoreCollection(requestsCollection, db.requests || []);
    return;
  }
  fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2), "utf8");
}

async function writeFirestoreCollection(collection, records) {
  for (let offset = 0; offset < records.length; offset += 450) {
    const batch = firestore.batch();
    records.slice(offset, offset + 450).forEach(record => {
      batch.set(collection.doc(String(record.id)), record);
    });
    await batch.commit();
  }
}

async function saveSession(id, user, expiresAt) {
  if (sessionsCollection) {
    await sessionsCollection.doc(id).set({ user, expiresAt });
  }
}

async function readSession(id) {
  if (!sessionsCollection) return null;
  const ref = sessionsCollection.doc(id);
  const snapshot = await ref.get();
  if (!snapshot.exists) return null;
  const value = snapshot.data();
  if (Date.parse(value.expiresAt) <= Date.now()) {
    await ref.delete();
    return null;
  }
  return value.user;
}

async function deleteSession(id) {
  if (sessionsCollection) await sessionsCollection.doc(id).delete();
}

function uploadFile(stream, options) {
  if (!storageBucket) throw new Error("Firebase Storage is not configured");
  const storagePath = `veyroai/requests/${options.requestId}/${require("crypto").randomBytes(12).toString("hex")}-${options.name}`;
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
  if (!storageBucket) throw new Error("Firebase Storage is not configured");
  const safeName = String(options.name || "attachment")
    .replace(/[\/\\]/g, "_")
    .replace(/[^a-zA-Z0-9._\u0600-\u06FF-]/g, "_")
    .slice(0, 180);
  const storagePath = `veyroai/requests/${options.userId}/${options.requestId}/${require("crypto").randomBytes(12).toString("hex")}-${safeName}`;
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
  if (!storageBucket) throw new Error("Firebase Storage is not configured");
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
  if (!storageBucket) throw new Error("Firebase Storage is not configured");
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
  readDb,
  writeDb,
  saveSession,
  readSession,
  deleteSession,
  uploadFile,
  createUploadTarget,
  verifyUploadedFile,
  getFileDownloadUrl,
  deleteFile,
  isFirebase: () => Boolean(usersCollection),
  provider: () => usersCollection ? "Firebase Firestore + Storage" : "ملف JSON محلي (تطوير فقط)"
};
