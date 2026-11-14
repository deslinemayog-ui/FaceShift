const fs = require("fs");
const path = require("path");
const https = require("https");

const TOKEN = process.env.GITHUB_TOKEN || "";
if (!TOKEN) {
  console.error("Missing GITHUB_TOKEN environment variable.");
  process.exit(1);
}
const OWNER = "deslinemayog-ui";
const REPO = "FaceShift";
const RELEASE_ID = 440234366;

const filesToUpload = [
  { name: "FaceShift-1.0.0-arm64.dmg", path: path.resolve(__dirname, "../release/FaceShift-1.0.0-arm64.dmg") },
  { name: "FaceShift-1.0.0-arm64-mac.zip", path: path.resolve(__dirname, "../release/FaceShift-1.0.0-arm64-mac.zip") },
  { name: "FaceShift-Setup-1.0.0.exe", path: path.resolve(__dirname, "../release/FaceShift-Setup-1.0.0.exe") },
];

function apiRequest(url, method = "GET", headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const opts = {
      hostname: parsed.hostname,
      port: 443,
      path: parsed.pathname + parsed.search,
      method: method,
      headers: {
        "User-Agent": "FaceShift-Uploader",
        "Authorization": `token ${TOKEN}`,
        "Accept": "application/vnd.github.v3+json",
        ...headers,
      },
    };

    const req = https.request(opts, (res) => {
      let data = [];
      res.on("data", (chunk) => data.push(chunk));
      res.on("end", () => {
        const buf = Buffer.concat(data);
        if (res.statusCode >= 200 && res.statusCode < 300) {
          try {
            resolve({ statusCode: res.statusCode, body: JSON.parse(buf.toString()) });
          } catch {
            resolve({ statusCode: res.statusCode, body: buf.toString() });
          }
        } else {
          reject(new Error(`HTTP ${res.statusCode}: ${buf.toString()}`));
        }
      });
    });

    req.on("error", reject);
    if (body) {
      if (Buffer.isBuffer(body) || typeof body === "string") {
        req.write(body);
      } else if (body.pipe) {
        body.pipe(req);
        return;
      }
    }
    req.end();
  });
}

function uploadFile(uploadUrl, filePath, fileName) {
  return new Promise((resolve, reject) => {
    const stat = fs.statSync(filePath);
    const fileStream = fs.createReadStream(filePath);
    const parsed = new URL(`${uploadUrl}?name=${encodeURIComponent(fileName)}`);

    console.log(`[Upload] Uploading ${fileName} (${(stat.size / 1024 / 1024).toFixed(1)} MB)...`);

    const opts = {
      hostname: parsed.hostname,
      port: 443,
      path: parsed.pathname + parsed.search,
      method: "POST",
      headers: {
        "User-Agent": "FaceShift-Uploader",
        "Authorization": `token ${TOKEN}`,
        "Content-Type": "application/octet-stream",
        "Content-Length": stat.size,
      },
    };

    let uploadedBytes = 0;
    let lastPercent = 0;
    fileStream.on("data", (chunk) => {
      uploadedBytes += chunk.length;
      const pct = Math.floor((uploadedBytes / stat.size) * 100);
      if (pct >= lastPercent + 10 || pct === 100) {
        lastPercent = pct;
        process.stdout.write(`  ${pct}%...`);
      }
    });

    const req = https.request(opts, (res) => {
      let data = [];
      res.on("data", (chunk) => data.push(chunk));
      res.on("end", () => {
        console.log(` Done! HTTP ${res.statusCode}`);
        if (res.statusCode >= 200 && res.statusCode < 300) {
          resolve(JSON.parse(Buffer.concat(data).toString()));
        } else {
          reject(new Error(`Upload failed HTTP ${res.statusCode}: ${Buffer.concat(data).toString()}`));
        }
      });
    });

    req.on("error", reject);
    fileStream.pipe(req);
  });
}

async function main() {
  console.log("=== 1. Fetching current release info ===");
  const releaseRes = await apiRequest(`https://api.github.com/repos/${OWNER}/${REPO}/releases/${RELEASE_ID}`);
  const release = releaseRes.body;
  console.log(`Release: ${release.name} (tag: ${release.tag_name})`);

  const existingAssets = release.assets || [];
  const targetNames = new Set(filesToUpload.map((f) => f.name));

  console.log("\n=== 2. Deleting obsolete assets to be replaced ===");
  for (const asset of existingAssets) {
    if (targetNames.has(asset.name)) {
      console.log(`[Delete] Deleting existing asset: ${asset.name} (id: ${asset.id})...`);
      await apiRequest(`https://api.github.com/repos/${OWNER}/${REPO}/releases/assets/${asset.id}`, "DELETE");
      console.log(`[Delete] Deleted ${asset.name} successfully.`);
    }
  }

  console.log("\n=== 3. Uploading newly built replacement assets ===");
  const uploadUrl = `https://uploads.github.com/repos/${OWNER}/${REPO}/releases/${RELEASE_ID}/assets`;
  for (const file of filesToUpload) {
    if (!fs.existsSync(file.path)) {
      throw new Error(`File not found: ${file.path}`);
    }
    const uploaded = await uploadFile(uploadUrl, file.path, file.name);
    console.log(`[Success] Asset uploaded: ${uploaded.name} -> ${uploaded.browser_download_url}`);
  }

  console.log("\n=== 4. Verifying updated release assets ===");
  const verifyRes = await apiRequest(`https://api.github.com/repos/${OWNER}/${REPO}/releases/${RELEASE_ID}`);
  for (const a of verifyRes.body.assets) {
    console.log(`- ${a.name} (${(a.size / 1024 / 1024).toFixed(1)} MB): ${a.browser_download_url}`);
  }
  console.log("\n🎉 All release assets successfully replaced with zero URL changes!");
}

main().catch((err) => {
  console.error("FATAL ERROR:", err);
  process.exit(1);
});

