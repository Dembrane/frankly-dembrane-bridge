# Frankly Dembrane Bridge

This repo contains a single Firebase Functions v2 HTTP bridge that accepts a Frankly recording payload, downloads the Agora MP4, extracts a single MP3, uploads that MP3 into a Dembrane project, confirms the upload, and finishes the conversation.

This repo is bridge-only. It does not patch or deploy anything in `../frankly`.

## Request Contract

`POST` the deployed function URL with:

```json
{
  "agoraFileUrl": "https://...",
  "dembraneProjectId": "<your-dembrane-project-id>",
  "recordingSessionId": "optional-session-id",
  "artifactKey": "optional-artifact-key",
  "eventId": "optional-event-id",
  "communityId": "optional-community-id",
  "roomType": "optional-room-type",
  "breakoutSessionId": "optional-breakout-id",
  "gcsPath": "optional-gcs-path"
}
```

Required header:

```text
Authorization: Bearer <BRIDGE_SHARED_SECRET>
```

## Environment Variables

Create a project-specific env file at `functions/.env.<your-firebase-project-id>` with:

```dotenv
BRIDGE_SHARED_SECRET=replace-me
DEMBRANE_API_BASE_URL=https://api.dembrane.com/api
DEMBRANE_SOURCE=FRANKLY_AGORA_BRIDGE
```

The example template lives in [functions/.env.example](/Users/dattran/Development/frankly-dembrane-bridge/functions/.env.example).

## Deploy

Install dependencies:

```bash
cd /Users/dattran/Development/frankly-dembrane-bridge/functions
npm install
```

Deploy to the existing POC Firebase project:

```bash
cd /Users/dattran/Development/frankly-dembrane-bridge
firebase deploy --project <your-firebase-project-id> --only functions:bridge-poc
```

The dedicated Firebase codebase is defined in [firebase.json](/Users/dattran/Development/frankly-dembrane-bridge/firebase.json), which keeps this repo from colliding with function deploys from `../frankly`.

## Local Smoke Test

Verify the extraction helper locally:

```bash
cd /Users/dattran/Development/frankly-dembrane-bridge/functions
node -e 'const fs=require("node:fs/promises"); const path=require("node:path"); const {extractMp3FromMp4}=require("./bridge"); (async()=>{ const out=path.join("/tmp","bridge-smoke.mp3"); await extractMp3FromMp4("/Users/dattran/Development/echo/echo/frontend/public/video/auth-hero.mp4", out); const stat=await fs.stat(out); console.log({out,size:stat.size}); })().catch((err)=>{ console.error(err); process.exit(1); })'
```

## Live Curl Test

```bash
curl -X POST "FUNCTION_URL" \
  -H "Authorization: Bearer $BRIDGE_SHARED_SECRET" \
  -H "Content-Type: application/json" \
  -d '{
    "agoraFileUrl": "https://samplelib.com/mp4/sample-30s.mp4",
    "dembraneProjectId": "<your-dembrane-project-id>",
    "recordingSessionId": "manual-poc-test",
    "artifactKey": "samplelib-30s-21mb"
  }'
```

Expected result:

- HTTP `200`
- JSON response containing `conversationId`
- A new finished conversation appears in the target Dembrane project

## Notes

- The function is intentionally minimal: no chunking, no persistence, and no retry queue.
- Uploads are sent to Dembrane as a single `audio/mpeg` chunk.
- Downloads are capped at `512 MB` in the current implementation.

## Frankly Admin Promotion

If you need to make someone an admin on Frankly:

- **Specific Space Admin:** In the Frankly app, navigate to that space's **Members** screen and change their role to **Admin**.
- **Instance-Level Admin (Owner):** There is no in-app flow for full instance-level access yet. You must promote them in Firebase by setting `publicUser/<UID>.appRole = "owner"` in the live Firestore project `dembrane-frankly-poc`.

### Firebase CLI Flow

1. Log in to Firebase:
   ```bash
   npx --yes firebase-tools login --reauth --no-localhost
   ```

2. List sessions and copy the `access_token`:
   ```bash
   npx --yes firebase-tools login:list --json
   ```

3. Set env variables and patch the document:
   ```bash
   TOKEN='<access_token>'
   PROJECT='dembrane-frankly-poc'
   UID='<firebase_uid>'

   curl -X PATCH \
     -H "Authorization: Bearer $TOKEN" \
     -H "Content-Type: application/json" \
     "https://firestore.googleapis.com/v1/projects/$PROJECT/databases/(default)/documents/publicUser/$UID?updateMask.fieldPaths=appRole" \
     -d '{"fields":{"appRole":{"stringValue":"owner"}}}'
   ```

4. Verify the change:
   ```bash
   curl \
     -H "Authorization: Bearer $TOKEN" \
     "https://firestore.googleapis.com/v1/projects/$PROJECT/databases/(default)/documents/publicUser/$UID?mask.fieldPaths=displayName&mask.fieldPaths=appRole"
   ```

