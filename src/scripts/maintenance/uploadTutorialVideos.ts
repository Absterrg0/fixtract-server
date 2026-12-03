/**
 * One-off upload of the wizard tutorial videos to the private S3 bucket.
 *
 *   npm run upload:tutorial-videos -- <dir>
 *
 * <dir> must contain the 8 files named after the key basenames in
 * src/constants/tutorialVideos.ts (4 x .mp4 plus 4 x .jpg posters).
 * Uses AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY / AWS_REGION / S3_BUCKET_NAME
 * from the environment (or .env). Re-running overwrites the objects.
 */
import dotenv from "dotenv";
import fs from "fs";
import path from "path";
import { TUTORIAL_VIDEOS } from "../../constants/tutorialVideos";

dotenv.config();

const REQUIRED_ENV = ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_REGION", "S3_BUCKET_NAME"] as const;
const CACHE_CONTROL = "public, max-age=31536000, immutable";

const contentTypeFor = (key: string) => (key.endsWith(".mp4") ? "video/mp4" : "image/jpeg");

const fail = (message: string): never => {
  console.error(`upload:tutorial-videos: ${message}`);
  process.exit(1);
};

async function main() {
  const dirArg = process.argv[2];
  if (!dirArg) fail("missing directory. Usage: npm run upload:tutorial-videos -- <dir>");
  const dir = path.resolve(dirArg);
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) fail(`not a directory: ${dir}`);

  const missingEnv = REQUIRED_ENV.filter((name) => !process.env[name]);
  if (missingEnv.length) fail(`missing environment variable(s): ${missingEnv.join(", ")}`);

  const keys = Object.values(TUTORIAL_VIDEOS).flatMap((v) => [v.videoKey, v.posterKey]);
  const files = keys.map((key) => ({ key, file: path.join(dir, path.posix.basename(key)) }));
  const missingFiles = files.filter(({ file }) => !fs.existsSync(file) || !fs.statSync(file).isFile());
  if (missingFiles.length) {
    fail(`missing file(s) in ${dir}:\n${missingFiles.map(({ file }) => `  - ${path.basename(file)}`).join("\n")}`);
  }

  // Imported after the env check: s3Upload reads the bucket and credentials at load time.
  const { uploadBufferToS3 } = await import("../../utils/s3Upload");

  console.log(`Uploading ${files.length} files to s3://${process.env.S3_BUCKET_NAME}/ ...`);
  for (const { key, file } of files) {
    const buffer = fs.readFileSync(file);
    const contentType = contentTypeFor(key);
    await uploadBufferToS3(buffer, key, contentType, "inline", { cacheControl: CACHE_CONTROL });
    console.log(`  uploaded ${key} (${contentType}, ${(buffer.length / (1024 * 1024)).toFixed(1)} MB)`);
  }
  console.log("Done. The API caches the video list for up to 6h; redeploy or restart to pick up new files sooner.");
}

main().catch((error) => {
  console.error("upload:tutorial-videos failed:", error instanceof Error ? error.message : error);
  process.exit(1);
});
