# VeyroAI deployment

The production app uses **Firebase Authentication** exclusively for login, and **Firebase Firestore** (Spark free tier compatible) for accounts, reports, persistent login sessions, and free built-in file attachments (up to 4 MiB per file / 20 MiB per report).

Optionally, if you want to upload large files (up to 1 GiB) for free on Vercel Hobby, create a **Vercel Blob** store (`Storage → Create → Blob`) which injects `BLOB_READ_WRITE_TOKEN` automatically.

## Firebase setup (Free Spark Plan)

1. In Firebase project `prof-c7036`:
   - Enable **Firebase Authentication** → Sign-in method → **Email/Password**.
   - Add your domain (e.g. `project.veyroai.online`) to **Authentication → Settings → Authorized domains**.
   - Create a **Firestore** database in Standard / Native mode.
2. Keep `firestore.rules` set to deny direct client access (`allow read, write: if false;`). The server verifies Firebase ID tokens using Firebase Admin credentials.
3. Public web app config is included in `firebase-web-config.json` (can also be overridden via Vercel environment variables).

## Vercel setup

The repository includes `server.js` and `api/[...path].js`; `index.html` is served for `/`.

In **Vercel Project → Settings → Environment Variables**, add:

- `FIREBASE_SERVICE_ACCOUNT_JSON` (**Secret**): the complete service account JSON generated from **Firebase Project settings → Service accounts → Generate new private key**.
- `INITIAL_ADMIN_EMAIL` (**Config**): the email of the primary admin account in Firebase Authentication.

*(Optional)* For large file uploads (up to 1 GiB) on Vercel Hobby free tier:
- In Vercel Project → **Storage** → **Create Database** → **Blob** (injects `BLOB_READ_WRITE_TOKEN` automatically).

Do not commit `.env`, service-account JSON files, passwords, or API secrets.

## Syncing users between Firebase Console and the Dashboard

- Any user created directly in **Firebase Console → Authentication** automatically syncs into Firestore and the Admin dashboard, and can log in immediately.
- Any user created by an Admin in the dashboard is created in **Firebase Authentication** and **Firestore** simultaneously, so they can log in from any browser or device immediately.
- Disabling or changing a user's role updates both **Firestore** and **Firebase Authentication**.
