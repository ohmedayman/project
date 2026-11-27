# VeyroAI deployment

The production app uses Firebase Firestore for accounts, reports, and persistent login sessions, and Firebase Storage for uploaded files. Local JSON storage is for development only.

## Firebase setup

1. In Firebase project `prof-c7036`, create a Firestore database in Native mode.
2. Enable Firebase Storage and create its default bucket.
3. Keep the Firestore and Storage rules in this repository set to deny direct client access. The server uses Firebase Admin credentials; uploads and downloads use short-lived, authenticated signed URLs.
4. Configure bucket CORS for browser uploads. Replace the bucket name with the exact bucket shown in Firebase Console:

   ```powershell
   gcloud storage buckets update gs://YOUR_BUCKET_NAME --cors-file=firebase-cors.json
   ```

5. In Firebase Project settings → Service accounts, generate a private key. Keep the JSON secret private.

## Vercel setup

The repository includes a catch-all Vercel API function at `api/[...path].js`; `index.html` is served as a static page.

In Vercel Project → Settings → Environment Variables, add these values for Production (and Preview only if needed):

- `FIREBASE_PROJECT_ID`: `prof-c7036`
- `FIREBASE_STORAGE_BUCKET`: the exact bucket name from Firebase Console
- `FIREBASE_SERVICE_ACCOUNT_JSON`: the complete service account JSON as a secret value
- `INITIAL_ADMIN_EMAIL`: the email for the first admin, used only when Firestore has no accounts
- `INITIAL_ADMIN_PASSWORD`: a new, strong password for the first admin

Do not commit `.env`, service-account JSON files, passwords, or API secrets. Vercel deploys automatically after the application files are pushed to the connected GitHub repository.

## Data migration

For a one-time migration of the local `data.json` account and report records, set `FIREBASE_MIGRATE_LOCAL_DATA=true` for the first Firebase startup. Then remove or set it to `false`. Local files in `uploads/` are not migrated; upload them again after deployment. Leave this option disabled for a new production database.

## File uploads

Files and folders upload directly from the browser to Firebase Storage through short-lived signed URLs, avoiding Vercel's serverless request-body size limits. A report can include up to 500 files, with a combined maximum of 1 GiB.
