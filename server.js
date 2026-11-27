require("dotenv").config();
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const Busboy = require("busboy");
const database = require("./database");

const PORT = Number(process.env.PORT || 3000);
const UPLOADS_DIR = path.join(__dirname, "uploads");
const sessions = new Map();

function hash(password) {
  return crypto.createHash("sha256").update(password).digest("hex");
}

function send(res, status, data, extraHeaders = {}) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", ...extraHeaders });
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

function parseMultipart(req, requestId) {
  return new Promise((resolve, reject) => {
    const fields = {};
    const attachments = [];
    const uploadJobs = [];
    let totalSize = 0;
    let fileSizeExceeded = false;
    const busboy = Busboy({
      headers: req.headers,
      limits: { files:500, fields:100, fileSize:1024*1024*1024, parts:600 }
    });
    busboy.on("field", (name, value) => { fields[name] = value; });
    busboy.on("file", (name, stream, info) => {
      const safeName = String(info.filename || "attachment").replace(/[\/\\]/g,"_").replace(/[^a-zA-Z0-9._\u0600-\u06FF-]/g,"_").slice(0,180);
      if (database.isFirebase()) {
        let size = 0;
        stream.on("limit", () => { fileSizeExceeded = true; });
        stream.on("data", chunk => {
          size += chunk.length;
          totalSize += chunk.length;
        });
        uploadJobs.push(database.uploadFile(stream, {
          requestId,
          name: safeName,
          relativePath: fields[name + "_relative"] || info.filename || safeName,
          type: info.mimeType || "application/octet-stream",
          size
        }).then(result => {
          result.size = size;
          attachments.push(result);
        }));
        return;
      }
      if (!fs.existsSync(UPLOADS_DIR)) fs.mkdirSync(UPLOADS_DIR, { recursive:true });
      const ext = path.extname(safeName);
      const storedName = crypto.randomBytes(12).toString("hex") + ext;
      const filePath = path.join(UPLOADS_DIR, storedName);
      const output = fs.createWriteStream(filePath);
      let size = 0;
      let tooLarge = false;
      stream.on("limit", () => { tooLarge = true; fileSizeExceeded = true; });
      stream.on("data", chunk => {
        size += chunk.length;
        totalSize += chunk.length;
        if (totalSize > 1024*1024*1024) {
          tooLarge = true;
          stream.resume();
        }
      });
      stream.pipe(output);
      stream.on("limit", () => { tooLarge = true; });
      output.on("close", () => {
        if (tooLarge) {
          if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
        } else {
          const relativePath = String(fields[name + "_relative"] || info.filename || safeName);
          attachments.push({ name:safeName, relativePath, storedName, type:info.mimeType || "application/octet-stream", size });
        }
      });
    });
    busboy.on("finish", async () => {
      try {
        await Promise.all(uploadJobs);
        if (fileSizeExceeded || totalSize > 1024*1024*1024) {
          await Promise.all(attachments.filter(a => a.provider === "firebase").map(a => database.deleteFile(a.storedName)));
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

function getSessionId(req) {
  const cookie = req.headers.cookie || "";
  const match = cookie.match(/(?:^|;\s*)teamflow_sid=([^;]+)/);
  return match ? match[1] : null;
}

async function getSession(req) {
  const id = getSessionId(req);
  if (!id) return null;
  return await database.readSession(id) || sessions.get(id) || null;
}

function publicUser(user) {
  return { id: user.id, name: user.name, email: user.email, role: user.role, active: user.active, createdAt: user.createdAt };
}

const mime = { ".html":"text/html; charset=utf-8", ".js":"text/javascript; charset=utf-8", ".css":"text/css; charset=utf-8" };

async function handle(req, res) {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const pathname = decodeURIComponent(url.pathname);

  try {
    if (pathname.startsWith("/api/")) {
      const db = await database.readDb();
      const sessionId = getSessionId(req);
      const session = await getSession(req);

      if (pathname === "/api/session" && req.method === "GET") {
        return send(res, 200, { user: session ? publicUser(session) : null, storageMode: database.isFirebase() ? "firebase" : "local" });
      }
      if (pathname === "/api/login" && req.method === "POST") {
        const body = await parseBody(req);
        const user = db.users.find(u => u.email.toLowerCase() === String(body.email).trim().toLowerCase());
        if (!user || user.password !== hash(String(body.password)) || !user.active) {
          return send(res, 401, { error: "البريد الإلكتروني أو كلمة المرور غير صحيحة" });
        }
        const sid = crypto.randomBytes(24).toString("hex");
        const safeUser = publicUser(user);
        const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
        sessions.set(sid, safeUser);
        await database.saveSession(sid, safeUser, expiresAt);
        const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
        return send(res, 200, { user: safeUser, storageMode: database.isFirebase() ? "firebase" : "local" }, { "Set-Cookie": `teamflow_sid=${sid}; HttpOnly; Path=/; SameSite=Lax; Max-Age=604800${secure}` });
      }
      if (pathname === "/api/logout" && req.method === "POST") {
        if (sessionId) {
          sessions.delete(sessionId);
          await database.deleteSession(sessionId);
        }
        return send(res, 200, { ok: true }, { "Set-Cookie": "teamflow_sid=; HttpOnly; Path=/; Max-Age=0" });
      }

      if (!session) return send(res, 401, { error: "يلزم تسجيل الدخول" });

      const currentUser = db.users.find(user => user.id === session.id && user.active);
      if (!currentUser) {
        sessions.delete(sessionId);
        await database.deleteSession(sessionId);
        return send(res, 401, { error: "الحساب غير مفعل، سجّل الدخول مجددًا" });
      }

      if (pathname === "/api/uploads/sign" && req.method === "POST") {
        if (session.role !== "worker") return send(res, 403, { error: "العاملون فقط يمكنهم رفع الملفات" });
        if (!database.isFirebase()) return send(res, 400, { error: "الرفع المباشر يتطلب إعداد Firebase Storage" });
        const body = await parseBody(req);
        if (!Array.isArray(body.files) || body.files.length > 500) return send(res, 400, { error: "قائمة الملفات غير صالحة" });
        const totalSize = body.files.reduce((sum, file) => sum + (Number(file.size) || 0), 0);
        if (totalSize > 1024 * 1024 * 1024) return send(res, 400, { error: "إجمالي المرفقات يتجاوز 1 جيجا" });
        if (body.files.some(file => !file.name || !Number(file.size) || Number(file.size) < 0)) return send(res, 400, { error: "تأكد من اختيار ملفات صالحة" });
        const requestId = "req-" + crypto.randomBytes(6).toString("hex");
        const uploads = await Promise.all(body.files.map(file => database.createUploadTarget({
          userId: session.id,
          requestId,
          name: file.name,
          relativePath: file.relativePath,
          type: file.type,
          size: file.size
        })));
        return send(res, 200, { requestId, uploads });
      }

      if (pathname === "/api/users" && req.method === "GET") {
        if (session.role !== "admin") return send(res, 403, { error: "غير مصرح" });
        const role = url.searchParams.get("role");
        const users = role ? db.users.filter(u => u.role === role) : db.users;
        return send(res, 200, { users: users.map(publicUser) });
      }
      if (pathname === "/api/users" && req.method === "POST") {
        if (session.role !== "admin") return send(res, 403, { error: "غير مصرح" });
        const body = await parseBody(req);
        if (!body.name || !body.email || !body.password) return send(res, 400, { error: "جميع الحقول مطلوبة" });
        if (db.users.some(u => u.email.toLowerCase() === body.email.trim().toLowerCase())) return send(res, 409, { error: "البريد الإلكتروني مسجل بالفعل" });
        const role = body.role === "admin" ? "admin" : "worker";
        const user = { id: role+"-" + crypto.randomBytes(6).toString("hex"), name: body.name.trim(), email: body.email.trim().toLowerCase(), password: hash(body.password), role, active:true, createdAt:new Date().toISOString() };
        db.users.push(user); await database.writeDb(db);
        return send(res, 201, { user: publicUser(user) });
      }
      const toggleMatch = pathname.match(/^\/api\/users\/([^/]+)\/toggle$/);
      if (toggleMatch && req.method === "POST") {
        if (session.role !== "admin") return send(res, 403, { error: "غير مصرح" });
        const user = db.users.find(u => u.id === toggleMatch[1]);
        if (!user) return send(res, 404, { error: "العامل غير موجود" });
        if (user.id === "admin-1") return send(res, 403, { error:"لا يمكن إيقاف حساب الأدمن الرئيسي" });
        user.active = !user.active; await database.writeDb(db);
        return send(res, 200, { user: publicUser(user) });
      }

      if (pathname === "/api/requests" && req.method === "GET") {
        const requests = session.role === "admin" ? db.requests : db.requests.filter(r => r.workerId === session.id);
        return send(res, 200, { requests });
      }
      if (pathname === "/api/requests" && req.method === "POST") {
        if (session.role !== "worker") return send(res, 403, { error: "العاملون فقط يمكنهم إرسال الطلبات" });
        let body;
        let attachments = [];
        if ((req.headers["content-type"] || "").startsWith("multipart/form-data")) {
          const requestId = "req-"+crypto.randomBytes(6).toString("hex");
          const parsed = await parseMultipart(req, requestId);
          body = parsed.fields;
          attachments = parsed.attachments;
          body._requestId = requestId;
        } else {
          body = await parseBody(req);
        }
        if (!String(body.title || "").trim()) return send(res, 400, { error: "اكتب عنوان التقرير أو المهمة" });
        if (Array.isArray(body.attachments) && body.attachments.length) {
          const requestId = String(body.requestId || "");
          const ownerPrefix = `veyroai/requests/${session.id}/${requestId}/`;
          if (!requestId || body.attachments.some(file => !String(file.storedName || "").startsWith(ownerPrefix))) {
            return send(res, 400, { error: "مرفق غير صالح لهذا الحساب" });
          }
          if (db.requests.some(request => request.id === requestId)) {
            return send(res, 409, { error: "تم إرسال هذا التقرير بالفعل" });
          }
          const verified = await Promise.all(body.attachments.map(async file => {
            const metadata = await database.verifyUploadedFile(file.storedName);
            if (!metadata) throw new Error("تعذر العثور على أحد الملفات المرفوعة");
            return {
              name: String(file.name || "attachment"),
              relativePath: String(file.relativePath || file.name || "attachment"),
              storedName: file.storedName,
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
          id:body._requestId || (attachments.length ? body.requestId : null) || "req-"+crypto.randomBytes(6).toString("hex"),
          workerId:session.id,
          workerName:body.workerName?.trim() || session.name,
          studentId:String(body.studentId || "").trim(),
          title:body.title.trim(),
          project:String(body.project || "").trim(),
          type:body.type || "report",
          priority:body.priority || "medium",
          reportDate:body.reportDate || body.dueDate || new Date().toISOString().slice(0,10),
          dueDate:body.dueDate || body.reportDate || new Date().toISOString().slice(0,10),
          completedWork:String(body.completedWork || "").trim(),
          inProgressWork:String(body.inProgressWork || "").trim(),
          issue:String(body.issue || "").trim(),
          issueResolved:body.issueResolved || "لم يتم التحديد",
          needsHelp:body.needsHelp || "لا",
          helpNeeded:String(body.helpNeeded || "").trim(),
          waitingForWork:body.waitingForWork || "لا",
          details:String(body.details || "").trim(),
          attachments,
          status:"pending",
          createdAt:new Date().toISOString(),
          updatedAt:new Date().toISOString()
        };
        db.requests.unshift(request); await database.writeDb(db);
        return send(res, 201, { request });
      }
      const statusMatch = pathname.match(/^\/api\/requests\/([^/]+)\/status$/);
      if (statusMatch && req.method === "POST") {
        if (session.role !== "admin") return send(res, 403, { error: "غير مصرح" });
        const body = await parseBody(req);
        if (!["pending","progress","approved","rejected"].includes(body.status)) return send(res, 400, { error: "حالة غير صالحة" });
        const request = db.requests.find(r => r.id === statusMatch[1]);
        if (!request) return send(res, 404, { error: "الطلب غير موجود" });
        request.status = body.status; request.updatedAt = new Date().toISOString(); await database.writeDb(db);
        return send(res, 200, { request });
      }
      const attachmentMatch = pathname.match(/^\/api\/attachments\/([^/]+)\/(.+)$/);
      if (attachmentMatch && req.method === "GET") {
        const request = db.requests.find(r => r.id === attachmentMatch[1]);
        if (!request) return send(res, 404, { error:"الطلب غير موجود" });
        if (session.role !== "admin" && request.workerId !== session.id) return send(res, 403, { error:"غير مصرح" });
        const attachment = (request.attachments || []).find(a => a.storedName === attachmentMatch[2]);
        if (!attachment) return send(res, 404, { error:"الملف غير موجود" });
        if (attachment.provider === "firebase") {
          const url = await database.getFileDownloadUrl(attachment.storedName);
          res.writeHead(302, { Location:url });
          return res.end();
        }

        const filePath = path.join(UPLOADS_DIR, attachment.storedName);
        if (!fs.existsSync(filePath)) return send(res, 404, { error:"الملف غير موجود على الخادم" });
        res.writeHead(200, {
          "Content-Type": attachment.type || "application/octet-stream",
          "Content-Disposition": `inline; filename*=UTF-8''${encodeURIComponent(attachment.name)}`
        });
        return fs.createReadStream(filePath).pipe(res);
      }
      return send(res, 404, { error: "المسار غير موجود" });
    }

    const filePath = pathname === "/" ? path.join(__dirname, "index.html") : path.join(__dirname, pathname);
    if (!filePath.startsWith(__dirname)) return send(res, 403, { error:"Forbidden" });
    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) return send(res, 404, { error:"Not found" });
    res.writeHead(200, { "Content-Type": mime[path.extname(filePath)] || "application/octet-stream" });
    fs.createReadStream(filePath).pipe(res);
  } catch (error) {
    send(res, 500, { error: error.message || "خطأ داخلي" });
  }
}

const databaseReady = database.init();
const server = http.createServer(handle);

if (require.main === module) {
  databaseReady.then(() => {
    server.listen(PORT, "0.0.0.0", () => {
      console.log(`VeyroAI يعمل على http://localhost:${PORT}`);
      console.log(`قاعدة البيانات: ${database.provider()}`);
    });
  }).catch(error => {
    console.error("فشل الاتصال بقاعدة البيانات:", error.message);
    process.exit(1);
  });
}

module.exports = async function vercelHandler(req, res) {
  try {
    await databaseReady;
    return await handle(req, res);
  } catch (error) {
    return send(res, 500, { error: "تعذر الاتصال بخدمات المنصة" });
  }
};
