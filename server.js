require("dotenv").config();
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { Readable } = require("stream");
const Busboy = require("busboy");
const database = require("./database");

const PORT = Number(process.env.PORT || 3000);
const INDEX_HTML_PATH = path.join(__dirname, "index.html");

let initPromise = null;

async function ensureDbReady() {
  if (database.isFirebase()) return;
  if (!initPromise) {
    initPromise = database.init().catch(error => {
      initPromise = null;
      throw error;
    });
  }
  await initPromise;
}

function send(res, status, data, extraHeaders = {}) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate",
    "Pragma": "no-cache",
    "Expires": "0",
    ...extraHeaders
  });
  res.end(JSON.stringify(data));
}

function parseBody(req) {
  return new Promise((resolve, reject) => {
    if (req.body !== undefined) {
      if (Buffer.isBuffer(req.body)) {
        try { return resolve(JSON.parse(req.body.toString("utf8"))); }
        catch (_) { return reject(new Error("Invalid JSON")); }
      }
      if (typeof req.body === "object" && req.body !== null) return resolve(req.body);
      if (typeof req.body === "string") {
        try { return resolve(req.body ? JSON.parse(req.body) : {}); }
        catch (_) { return reject(new Error("Invalid JSON")); }
      }
    }
    let body = "";
    req.on("data", chunk => {
      body += chunk;
      if (body.length > 26e6) {
        req.destroy();
        reject(new Error("Request too large"));
      }
    });
    req.on("end", () => {
      try { resolve(body ? JSON.parse(body) : {}); }
      catch (_) { reject(new Error("Invalid JSON")); }
    });
  });
}

function parseMultipart(req, requestId, userId) {
  return new Promise((resolve, reject) => {
    const fields = {};
    const attachments = [];
    const uploadJobs = [];
    let totalSize = 0;
    let fileSizeExceeded = false;
    const busboy = Busboy({
      headers: req.headers,
      limits: { files: 500, fields: 100, fileSize: 1024 * 1024 * 1024, parts: 600 }
    });
    busboy.on("field", (name, value) => { fields[name] = value; });
    busboy.on("file", (name, stream, info) => {
      const safeName = String(info.filename || "attachment")
        .replace(/[\/\\]/g, "_")
        .replace(/[^a-zA-Z0-9._\u0600-\u06FF-]/g, "_")
        .slice(0, 180);
      let size = 0;
      stream.on("limit", () => { fileSizeExceeded = true; });
      stream.on("data", chunk => {
        size += chunk.length;
        totalSize += chunk.length;
      });
      uploadJobs.push(
        database.uploadFile(stream, {
          userId,
          requestId,
          name: safeName,
          relativePath: fields[name + "_relative"] || info.filename || safeName,
          type: info.mimeType || "application/octet-stream",
          size
        }).then(result => {
          result.size = size;
          attachments.push(result);
        })
      );
    });
    busboy.on("finish", async () => {
      try {
        await Promise.all(uploadJobs);
        if (fileSizeExceeded || totalSize > 1024 * 1024 * 1024) {
          await Promise.all(attachments.map(a => database.deleteFile(a.storedName)));
          return reject(new Error("إجمالي المرفقات أو حجم أحد الملفات يتجاوز 1 جيجا"));
        }
        resolve({ fields, attachments });
      } catch (error) {
        reject(error);
      }
    });
    busboy.on("error", reject);
    req.pipe(busboy);
  });
}

function isHttpsRequest(req) {
  const proto = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
  return proto === "https" || Boolean(req.socket && req.socket.encrypted);
}

function getSessionId(req) {
  const cookie = req.headers.cookie || "";
  const match = cookie.match(/(?:^|;\s*)teamflow_sid=([^;]+)/);
  return match ? match[1] : null;
}

function getBearerToken(req) {
  const header = String(req.headers.authorization || "").trim();
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : null;
}

function publicUser(user) {
  return {
    id: user.id,
    authUid: user.authUid || null,
    name: user.name,
    email: user.email,
    role: user.role,
    active: Boolean(user.active),
    authLinked: user.authLinked !== false,
    isPrimaryAdmin: Boolean(user.isPrimaryAdmin || user.id === "admin-1"),
    createdAt: user.createdAt
  };
}

function isPrimaryAdminUser(user) {
  const initialEmail = String(process.env.INITIAL_ADMIN_EMAIL || "").trim().toLowerCase();
  return Boolean(
    user &&
    (user.id === "admin-1" ||
     user.isPrimaryAdmin ||
     (initialEmail && String(user.email || "").trim().toLowerCase() === initialEmail))
  );
}

function workerOwnsRequest(user, request) {
  if (!user || !request) return false;
  if (request.workerId === user.id) return true;
  if (user.authUid && request.workerId === user.authUid) return true;
  if (request.workerEmail && user.email && request.workerEmail.toLowerCase() === user.email.toLowerCase()) return true;
  return false;
}

function mapFirebaseAuthError(error) {
  const code = error && error.code ? String(error.code) : "";
  if (code === "auth/email-already-exists") return { status: 409, message: "البريد الإلكتروني مسجل بالفعل في Firebase" };
  if (code === "auth/invalid-password") return { status: 400, message: "كلمة المرور يجب أن تكون 6 أحرف على الأقل" };
  if (code === "auth/invalid-email") return { status: 400, message: "صيغة البريد الإلكتروني غير صحيحة" };
  if (code === "auth/operation-not-allowed") return { status: 400, message: "يجب تفعيل تسجيل الدخول بالبريد وكلمة المرور في Firebase Authentication" };
  if (code === "auth/id-token-expired") return { status: 401, message: "انتهت صلاحية جلسة Firebase، أعد تسجيل الدخول" };
  if (code === "auth/id-token-revoked") return { status: 401, message: "تم إيقاف الجلسة في Firebase، أعد تسجيل الدخول" };
  if (code === "auth/argument-error" || code === "auth/invalid-id-token") return { status: 401, message: "رمز التحقق من Firebase غير صالح" };
  return null;
}

async function resolveAuthenticatedUser(req) {
  const bearer = getBearerToken(req);
  const sid = getSessionId(req);

  if (bearer) {
    try {
      const decoded = await database.verifyFirebaseIdToken(bearer);
      const authUser = await database.getAuthUser(decoded.uid);
      if (!authUser || authUser.disabled) {
        if (sid) await database.deleteSession(sid);
        return { user: null, clearCookie: Boolean(sid), error: "تم تعطيل هذا الحساب في Firebase" };
      }
      const liveUser = await database.syncSingleAuthUser(authUser);
      if (!liveUser.active) {
        if (sid) await database.deleteSession(sid);
        return { user: null, clearCookie: Boolean(sid), error: "هذا الحساب موقوف من قِبل الإدارة" };
      }
      return { user: liveUser, sid };
    } catch (error) {
      const mapped = mapFirebaseAuthError(error);
      if (!sid) {
        return { user: null, clearCookie: false, error: mapped ? mapped.message : "تعذر التحقق من جلسة Firebase" };
      }
    }
  }

  if (sid) {
    const sessionUser = await database.readSession(sid);
    if (!sessionUser) {
      return { user: null, clearCookie: true };
    }
    const uid = sessionUser.authUid || sessionUser.id;
    const authUser = uid ? await database.getAuthUser(uid) : null;
    if (!authUser || authUser.disabled) {
      await database.deleteSession(sid);
      return { user: null, clearCookie: true, error: "تم تعطيل هذا الحساب في Firebase" };
    }
    const liveUser = await database.syncSingleAuthUser(authUser);
    if (!liveUser.active) {
      await database.deleteSession(sid);
      return { user: null, clearCookie: true, error: "الحساب موقوف، سجّل الدخول مجددًا" };
    }
    return { user: liveUser, sid };
  }

  return { user: null, clearCookie: false };
}

async function handle(req, res) {
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch (_) {
    return send(res, 400, { error: "Invalid request path" });
  }

  try {
    if (!pathname.startsWith("/api/")) {
      if ((req.method === "GET" || req.method === "HEAD") && (pathname === "/" || pathname === "/index.html")) {
        const html = await fs.promises.readFile(INDEX_HTML_PATH, "utf8");
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-cache"
        });
        return res.end(req.method === "HEAD" ? undefined : html);
      }
      return send(res, 404, { error: "Not found" });
    }

    if (pathname === "/api/config" && req.method === "GET") {
      let backendReady = false;
      let backendError = null;
      try {
        await ensureDbReady();
        backendReady = database.isFirebase();
      } catch (err) {
        backendError = err.message || "تعذر الاتصال بـ Firebase";
      }
      const webConfig = database.getPublicFirebaseConfig();
      return send(res, 200, {
        firebaseConfigured: webConfig.configured,
        firebaseConfig: webConfig.config,
        missingWebConfig: webConfig.missing,
        backendReady,
        backendError,
        storageReady: database.hasStorage(),
        storageMode: database.getStorageMode(),
        projectId: database.projectId() || webConfig.config?.projectId || null
      });
    }

    try {
      await ensureDbReady();
    } catch (err) {
      return send(res, 503, { error: err.message || "إعدادات Firebase غير مكتملة على الخادم" });
    }

    if (pathname === "/api/session" && req.method === "GET") {
      const auth = await resolveAuthenticatedUser(req);
      const extraHeaders = auth.clearCookie
        ? { "Set-Cookie": "teamflow_sid=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0" }
        : {};
      return send(
        res,
        200,
        { user: auth.user ? publicUser(auth.user) : null, storageMode: database.getStorageMode() },
        extraHeaders
      );
    }

    if (pathname === "/api/login" && req.method === "POST") {
      const body = await parseBody(req);
      const idToken = getBearerToken(req) || String(body.idToken || "").trim();
      if (!idToken) {
        return send(res, 400, { error: "تسجيل الدخول مسموح عبر Firebase Authentication فقط" });
      }

      let decoded;
      try {
        decoded = await database.verifyFirebaseIdToken(idToken);
      } catch (err) {
        const mapped = mapFirebaseAuthError(err);
        return send(res, mapped ? mapped.status : 401, { error: mapped ? mapped.message : "فشل التحقق من حساب Firebase" });
      }

      const authUser = await database.getAuthUser(decoded.uid);
      if (!authUser || authUser.disabled) {
        return send(res, 403, { error: "هذا الحساب معطل في Firebase Authentication" });
      }

      const user = await database.syncSingleAuthUser(authUser);
      if (!user.active) {
        return send(res, 403, { error: "تم إيقاف هذا الحساب من قِبل الإدارة" });
      }

      const sid = crypto.randomBytes(24).toString("hex");
      const safeUser = publicUser(user);
      const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
      await database.saveSession(sid, safeUser, expiresAt);
      const secure = isHttpsRequest(req) ? "; Secure" : "";
      return send(
        res,
        200,
        { user: safeUser, storageMode: database.getStorageMode() },
        { "Set-Cookie": `teamflow_sid=${sid}; HttpOnly; Path=/; SameSite=Lax; Max-Age=604800${secure}` }
      );
    }

    if (pathname === "/api/logout" && req.method === "POST") {
      const sid = getSessionId(req);
      if (sid) await database.deleteSession(sid);
      return send(res, 200, { ok: true }, { "Set-Cookie": "teamflow_sid=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0" });
    }

    const auth = await resolveAuthenticatedUser(req);
    if (!auth.user) {
      const extraHeaders = auth.clearCookie
        ? { "Set-Cookie": "teamflow_sid=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0" }
        : {};
      return send(res, 401, { error: auth.error || "يلزم تسجيل الدخول عبر Firebase" }, extraHeaders);
    }
    const currentUser = auth.user;

    if (pathname === "/api/uploads/sign" && req.method === "POST") {
      if (currentUser.role !== "worker") return send(res, 403, { error: "العاملون فقط يمكنهم رفع الملفات" });
      const body = await parseBody(req);
      const mode = database.getStorageMode();
      if (!Array.isArray(body.files) || body.files.length === 0 || body.files.length > 500) {
        return send(res, 400, { error: "قائمة الملفات غير صالحة" });
      }
      if (body.files.some(file => !file.name || !Number(file.size) || Number(file.size) < 0)) {
        return send(res, 400, { error: "تأكد من اختيار ملفات صالحة" });
      }
      const totalSize = body.files.reduce((sum, file) => sum + (Number(file.size) || 0), 0);
      const requestId = "req-" + crypto.randomBytes(6).toString("hex");

      if (mode === "firestore") {
        const MAX_FS_FILE = 4 * 1024 * 1024;
        const MAX_FS_TOTAL = 20 * 1024 * 1024;
        const CHUNK_SIZE = 512 * 1024;
        if (body.files.length > 50) return send(res, 400, { error: "الحد الأقصى في التخزين المجاني هو 50 ملفًا في التقرير" });
        if (body.files.some(file => Number(file.size) > MAX_FS_FILE)) {
          return send(res, 400, { error: "الحد الأقصى لحجم الملف الواحد في التخزين المجاني (Firestore) هو 4 ميجابايت — يمكنك تفعيل Vercel Blob المجاني لملفات حتى 1 جيجا" });
        }
        if (totalSize > MAX_FS_TOTAL) {
          return send(res, 400, { error: "إجمالي المرفقات في التخزين المجاني يتجاوز 20 ميجابايت للتقرير" });
        }
        const uploads = await Promise.all(body.files.map(file => database.initFirestoreFileUpload({
          requestId,
          userId: currentUser.id,
          name: file.name,
          relativePath: file.relativePath,
          type: file.type,
          size: file.size,
          totalChunks: Math.max(1, Math.ceil(Number(file.size) / CHUNK_SIZE))
        })));
        return send(res, 200, { requestId, storageMode: mode, chunkSize: CHUNK_SIZE, uploads });
      }

      if (totalSize > 1024 * 1024 * 1024) return send(res, 400, { error: "إجمالي المرفقات يتجاوز 1 جيجا" });

      if (mode === "vercel-blob") {
        const uploads = body.files.map(file => {
          const safeName = String(file.name || "attachment")
            .replace(/[\/\\]/g, "_")
            .replace(/[^a-zA-Z0-9._\u0600-\u06FF-]/g, "_")
            .slice(0, 180) || "attachment";
          const storedName = `veyroai/requests/${currentUser.id}/${requestId}/${crypto.randomBytes(8).toString("hex")}-${safeName}`;
          return {
            name: safeName,
            relativePath: String(file.relativePath || file.name || safeName).slice(0, 1000),
            storedName,
            type: file.type || "application/octet-stream",
            size: Number(file.size) || 0,
            provider: "vercel-blob"
          };
        });
        return send(res, 200, { requestId, storageMode: mode, uploads });
      }

      const uploads = await Promise.all(body.files.map(file => database.createUploadTarget({
        userId: currentUser.id,
        requestId,
        name: file.name,
        relativePath: file.relativePath,
        type: file.type,
        size: file.size
      })));
      return send(res, 200, { requestId, storageMode: "firebase", uploads });
    }

    if (pathname === "/api/uploads/chunk" && req.method === "POST") {
      if (currentUser.role !== "worker") return send(res, 403, { error: "العاملون فقط يمكنهم رفع الملفات" });
      const body = await parseBody(req);
      if (!body.storedName || body.chunkIndex === undefined || !body.dataBase64) {
        return send(res, 400, { error: "بيانات جزء الملف غير مكتملة" });
      }
      await database.saveFirestoreFileChunk({
        storedName: body.storedName,
        userId: currentUser.id,
        chunkIndex: body.chunkIndex,
        dataBase64: body.dataBase64
      });
      return send(res, 200, { ok: true });
    }

    if (pathname === "/api/blob/upload" && req.method === "POST") {
      if (currentUser.role !== "worker") return send(res, 403, { error: "العاملون فقط يمكنهم رفع الملفات" });
      if (!database.hasVercelBlob()) return send(res, 400, { error: "Vercel Blob غير مفعل" });
      const body = await parseBody(req);
      const jsonResponse = await database.handleVercelBlobUpload({ req, body, user: currentUser });
      return send(res, 200, jsonResponse);
    }

    if (pathname === "/api/users" && req.method === "GET") {
      if (currentUser.role !== "admin") return send(res, 403, { error: "غير مصرح" });
      const role = url.searchParams.get("role");
      const allUsers = await database.syncUsersFromFirebaseAuth();
      const filtered = role ? allUsers.filter(u => u.role === role) : allUsers;
      return send(res, 200, { users: filtered.map(publicUser) });
    }

    if (pathname === "/api/users" && req.method === "POST") {
      if (currentUser.role !== "admin") return send(res, 403, { error: "غير مصرح" });
      const body = await parseBody(req);
      if (!body.name || !body.email || !body.password) {
        return send(res, 400, { error: "جميع الحقول مطلوبة" });
      }
      if (String(body.password).length < 6) {
        return send(res, 400, { error: "كلمة المرور يجب أن تكون 6 أحرف على الأقل" });
      }
      try {
        const user = await database.createFirebaseUser({
          name: body.name,
          email: body.email,
          password: body.password,
          role: body.role === "admin" ? "admin" : "worker"
        });
        return send(res, 201, { user: publicUser(user) });
      } catch (err) {
        const mapped = mapFirebaseAuthError(err);
        if (mapped) return send(res, mapped.status, { error: mapped.message });
        throw err;
      }
    }

    const toggleMatch = pathname.match(/^\/api\/users\/([^/]+)\/toggle$/);
    if (toggleMatch && req.method === "POST") {
      if (currentUser.role !== "admin") return send(res, 403, { error: "غير مصرح" });
      const targetUser = await database.getUserById(toggleMatch[1]);
      if (!targetUser) return send(res, 404, { error: "الحساب غير موجود" });
      if (isPrimaryAdminUser(targetUser)) return send(res, 403, { error: "لا يمكن إيقاف حساب الأدمن الرئيسي" });
      if (targetUser.id === currentUser.id) return send(res, 403, { error: "لا يمكنك إيقاف حسابك الحالي" });
      const updated = await database.updateUserActiveState(targetUser, !targetUser.active);
      return send(res, 200, { user: publicUser(updated) });
    }

    const roleMatch = pathname.match(/^\/api\/users\/([^/]+)\/role$/);
    if (roleMatch && req.method === "POST") {
      if (currentUser.role !== "admin") return send(res, 403, { error: "غير مصرح" });
      const body = await parseBody(req);
      if (!["admin", "worker"].includes(body.role)) return send(res, 400, { error: "صلاحية غير صالحة" });
      const targetUser = await database.getUserById(roleMatch[1]);
      if (!targetUser) return send(res, 404, { error: "الحساب غير موجود" });
      if (isPrimaryAdminUser(targetUser)) return send(res, 403, { error: "لا يمكن تغيير صلاحية الأدمن الرئيسي" });
      if (targetUser.id === currentUser.id) return send(res, 403, { error: "لا يمكنك تغيير صلاحية حسابك الحالي" });
      const updated = await database.updateUserRoleState(targetUser, body.role);
      return send(res, 200, { user: publicUser(updated) });
    }

    if (pathname === "/api/requests" && req.method === "GET") {
      const requests = currentUser.role === "admin"
        ? await database.listRequests()
        : await database.listRequestsForWorker(currentUser);
      return send(res, 200, { requests });
    }

    if (pathname === "/api/requests" && req.method === "POST") {
      if (currentUser.role !== "worker") return send(res, 403, { error: "العاملون فقط يمكنهم إرسال الطلبات" });
      let body;
      let attachments = [];
      if ((req.headers["content-type"] || "").startsWith("multipart/form-data")) {
        const requestId = "req-" + crypto.randomBytes(6).toString("hex");
        const parsed = await parseMultipart(req, requestId, currentUser.id);
        body = parsed.fields;
        attachments = parsed.attachments;
        body._requestId = requestId;
      } else {
        body = await parseBody(req);
      }

      if (!String(body.title || "").trim()) return send(res, 400, { error: "اكتب عنوان التقرير أو المهمة" });

      if (Array.isArray(body.attachments) && body.attachments.length) {
        const requestId = String(body.requestId || "");
        if (!requestId) return send(res, 400, { error: "معرف التقرير مطلوب للمرفقات" });
        const existingReq = await database.getRequestById(requestId);
        if (existingReq) {
          return send(res, 409, { error: "تم إرسال هذا التقرير بالفعل" });
        }
        const ownerPrefix = `veyroai/requests/${currentUser.id}/${requestId}/`;
        const verified = await Promise.all(body.attachments.map(async file => {
          const storedName = String(file.storedName || "");
          if (file.provider === "firestore" || storedName.startsWith("fsf-")) {
            return await database.verifyAndCommitFirestoreFile({
              storedName,
              userId: currentUser.id,
              requestId
            });
          }
          if (!storedName.startsWith(ownerPrefix)) {
            throw new Error("مرفق غير صالح لهذا الحساب");
          }
          if (file.provider === "vercel-blob") {
            const meta = await database.verifyVercelBlob(storedName);
            return {
              name: String(file.name || "attachment"),
              relativePath: String(file.relativePath || file.name || "attachment"),
              storedName,
              type: meta.type,
              size: meta.size,
              provider: "vercel-blob",
              blobAccess: file.blobAccess === "public" ? "public" : "private",
              url: meta.url
            };
          }
          const metadata = await database.verifyUploadedFile(storedName);
          if (!metadata) throw new Error("تعذر العثور على أحد الملفات المرفوعة");
          return {
            name: String(file.name || "attachment"),
            relativePath: String(file.relativePath || file.name || "attachment"),
            storedName,
            type: metadata.type,
            size: metadata.size,
            provider: "firebase"
          };
        }));
        if (verified.reduce((sum, file) => sum + file.size, 0) > 1024 * 1024 * 1024) {
          return send(res, 400, { error: "إجمالي المرفقات يتجاوز 1 جيجا" });
        }
        attachments = verified;
      }

      const request = {
        id: body._requestId || (attachments.length ? body.requestId : null) || "req-" + crypto.randomBytes(6).toString("hex"),
        workerId: currentUser.id,
        workerAuthUid: currentUser.authUid || currentUser.id,
        workerEmail: currentUser.email,
        workerName: body.workerName?.trim() || currentUser.name,
        studentId: String(body.studentId || "").trim(),
        title: body.title.trim(),
        project: String(body.project || "").trim(),
        type: body.type || "report",
        priority: body.priority || "medium",
        reportDate: body.reportDate || body.dueDate || new Date().toISOString().slice(0, 10),
        dueDate: body.dueDate || body.reportDate || new Date().toISOString().slice(0, 10),
        completedWork: String(body.completedWork || "").trim(),
        inProgressWork: String(body.inProgressWork || "").trim(),
        issue: String(body.issue || "").trim(),
        issueResolved: body.issueResolved || "لم يتم التحديد",
        needsHelp: body.needsHelp || "لا",
        helpNeeded: String(body.helpNeeded || "").trim(),
        waitingForWork: body.waitingForWork || "لا",
        details: String(body.details || "").trim(),
        attachments,
        status: "pending",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      };
      await database.createRequest(request);
      return send(res, 201, { request });
    }

    const statusMatch = pathname.match(/^\/api\/requests\/([^/]+)\/status$/);
    if (statusMatch && req.method === "POST") {
      if (currentUser.role !== "admin") return send(res, 403, { error: "غير مصرح" });
      const body = await parseBody(req);
      if (!["pending", "progress", "approved", "rejected"].includes(body.status)) {
        return send(res, 400, { error: "حالة غير صالحة" });
      }
      const updated = await database.updateRequestStatus(statusMatch[1], body.status);
      if (!updated) return send(res, 404, { error: "الطلب غير موجود" });
      return send(res, 200, { request: updated });
    }

    const attachmentMatch = pathname.match(/^\/api\/attachments\/([^/]+)\/(.+)$/);
    if (attachmentMatch && req.method === "GET") {
      const request = await database.getRequestById(attachmentMatch[1]);
      if (!request) return send(res, 404, { error: "الطلب غير موجود" });
      if (currentUser.role !== "admin" && !workerOwnsRequest(currentUser, request)) {
        return send(res, 403, { error: "غير مصرح" });
      }
      const attachment = (request.attachments || []).find(a => a.storedName === attachmentMatch[2]);
      if (!attachment) return send(res, 404, { error: "الملف غير موجود" });

      if (attachment.provider === "firestore" || String(attachment.storedName).startsWith("fsf-")) {
        const fileData = await database.getFirestoreFileStreamData(attachment.storedName);
        if (!fileData) return send(res, 404, { error: "الملف غير موجود" });
        const totalSize = fileData.chunks.reduce((s, b) => s + b.length, 0);
        res.writeHead(200, {
          "Content-Type": attachment.type || fileData.file.type || "application/octet-stream",
          "Content-Disposition": `inline; filename*=UTF-8''${encodeURIComponent(attachment.name || fileData.file.name || "attachment")}`,
          "Content-Length": totalSize,
          "Cache-Control": "no-store"
        });
        for (const chunk of fileData.chunks) {
          res.write(chunk);
        }
        return res.end();
      }

      if (attachment.provider === "vercel-blob") {
        const blobRes = await database.getVercelBlobFile(attachment.storedName, attachment.blobAccess || "private");
        if (!blobRes) return send(res, 404, { error: "الملف غير موجود" });
        res.writeHead(200, {
          "Content-Type": attachment.type || blobRes.blob.contentType || "application/octet-stream",
          "Content-Disposition": `inline; filename*=UTF-8''${encodeURIComponent(attachment.name || "attachment")}`,
          "Cache-Control": "no-store"
        });
        return Readable.fromWeb(blobRes.stream).pipe(res);
      }

      const signedUrl = await database.getFileDownloadUrl(attachment.storedName);
      res.writeHead(302, { Location: signedUrl, "Cache-Control": "no-store" });
      return res.end();
    }

    return send(res, 404, { error: "المسار غير موجود" });
  } catch (error) {
    return send(res, 500, { error: error.message || "خطأ داخلي" });
  }
}

const server = http.createServer(handle);

if (require.main === module) {
  ensureDbReady()
    .catch(error => {
      console.warn("تحذير اتصال Firebase عند بدء التشغيل:", error.message);
    })
    .finally(() => {
      server.listen(PORT, "0.0.0.0", () => {
        console.log(`VeyroAI يعمل على http://localhost:${PORT}`);
        console.log(`قاعدة البيانات: ${database.provider()}`);
      });
    });
}

module.exports = async function vercelHandler(req, res) {
  try {
    return await handle(req, res);
  } catch (error) {
    return send(res, 500, { error: error.message || "تعذر الاتصال بخدمات المنصة" });
  }
};
