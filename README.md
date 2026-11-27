# VeyroAI deployment

The production app uses **Firebase Authentication** exclusively for login, **Firebase Firestore** for accounts, reports, and persistent login sessions, and **Firebase Storage** for uploaded files.

## Firebase setup

1. In Firebase project `prof-c7036`:
   - Enable **Firebase Authentication** → Sign-in method → **Email/Password**.
   - Create a **Firestore** database in Native mode.
   - Enable **Firebase Storage** and create its default bucket.
2. Keep the Firestore and Storage rules in this repository set to deny direct client access. The server verifies Firebase ID tokens using Firebase Admin credentials; uploads and downloads use short-lived, authenticated signed URLs.
3. Configure bucket CORS for browser uploads. Replace the bucket name with the exact bucket shown in Firebase Console:

   ```powershell
   gcloud storage buckets update gs://YOUR_BUCKET_NAME --cors-file=firebase-cors.json
   ```

4. In **Firebase Project settings → Your apps → Web app**, copy `firebaseConfig` values (`apiKey`, `authDomain`, `projectId`, `storageBucket`, `messagingSenderId`, `appId`).
5. In **Firebase Project settings → Service accounts**, generate a private key. Keep the JSON secret private.

## Vercel setup

The repository includes `server.js` and `api/[...path].js`; `index.html` is served for `/`.

In **Vercel Project → Settings → Environment Variables**, add these values for Production (and Preview only if needed):

- `FIREBASE_PROJECT_ID`: `prof-c7036`
- `FIREBASE_STORAGE_BUCKET`: the exact bucket name from Firebase Console
- `FIREBASE_API_KEY`: `apiKey` from Firebase Web app config
- `FIREBASE_AUTH_DOMAIN`: `authDomain` (e.g. `prof-c7036.firebaseapp.com`)
- `FIREBASE_MESSAGING_SENDER_ID`: `messagingSenderId` from Firebase Web app config (optional)
- `FIREBASE_APP_ID`: `appId` from Firebase Web app config (optional)
- `FIREBASE_SERVICE_ACCOUNT_JSON`: the complete service account JSON as a secret value
- `INITIAL_ADMIN_EMAIL`: the email for the primary admin (automatically granted `admin` role in Firebase Auth + Firestore)
- `INITIAL_ADMIN_PASSWORD`: optional initial password if the admin account hasn't been created in Firebase Console yet

### Syncing users between Firebase Console and the Dashboard

- Any user created directly in **Firebase Console → Authentication** automatically syncs into Firestore and the Admin dashboard, and can log in immediately.
- Any user created by an Admin in the dashboard is created in **Firebase Authentication** and **Firestore** simultaneously, so they can log in from any browser or device immediately.
- Disabling or changing a user's role updates both **Firestore** and **Firebase Authentication**.

Do not commit `.env`, service-account JSON files, passwords, or API secrets.

## Data migration

For a one-time migration of the local `data.json` account and report records, set `FIREBASE_MIGRATE_LOCAL_DATA=true` for the first Firebase startup. Then remove or set it to `false`. Create matching Firebase Authentication accounts for migrated emails so users can sign in and access their existing records.
