require('dotenv').config();
const path = require('path');
const os = require('os');
const fs = require('fs/promises');
const { spawn } = require('child_process');

const { SQSClient, ReceiveMessageCommand, DeleteMessageCommand, ChangeMessageVisibilityCommand } = require("@aws-sdk/client-sqs");
const { s3, uploadFile } = require('../src/aws/s3');
const { GetObjectCommand } = require('@aws-sdk/client-s3');
const { updateJobDone, updateJobError } = require('../src/models/doneVideos.dynamo');

const sqs = new SQSClient({ region: process.env.AWS_REGION });
const QUEUE_URL = process.env.SQS_QUEUE_URL;
const qutUsername = process.env.QUT_USERNAME;

function streamToFile(stream, filePath) {
  const fsn = require('fs');
  return new Promise((resolve, reject) => {
    fsn.mkdirSync(path.dirname(filePath), { recursive: true });
    const out = fsn.createWriteStream(filePath);
    stream.pipe(out);
    stream.on('error', reject);
    out.on('error', reject);
    out.on('finish', resolve);
  });
}

async function runPython(inputPath, metaPath, framesDir) {
  const py = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
  const scriptPath = path.join(process.cwd(), 'scripts', 'carCounting.py');
  await new Promise((resolve, reject) => {
    const child = spawn(py, [scriptPath, '--input', inputPath, '--meta', metaPath, '--frames-dir', framesDir], { cwd: process.cwd() });
    child.stdout.on('data', d => process.stdout.write(d));
    child.stderr.on('data', d => process.stderr.write(d));
    child.on('exit', code => (code === 0 ? resolve() : reject(new Error('python exit ' + code))));
  });
}

async function handleJob(msg) {
  const data = JSON.parse(msg.Body);
  const { id, bucket, key, framesPrefix, metaKey } = data;

  const tmpDir = path.join(os.tmpdir(), `job-${id}`);
  const inputPath = path.join(tmpDir, 'input.mp4');
  const framesDir = path.join(tmpDir, 'frames');
  const metaPath = path.join(tmpDir, 'metadata.json');
  await fs.mkdir(framesDir, { recursive: true });

  // Download input video
  const resp = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  await streamToFile(resp.Body, inputPath);

  // Run YOLO script
  await runPython(inputPath, metaPath, framesDir);

  // Read meta and upload frames
  let meta = {};
  try { meta = JSON.parse(await fs.readFile(metaPath, 'utf8')); } catch {}
  const frameKeys = [];
  try {
    const files = await fs.readdir(framesDir);
    for (const f of files) {
      const body = await fs.readFile(path.join(framesDir, f));
      const frameKey = `${framesPrefix}${f}`;
      await uploadFile(frameKey, body, 'image/jpeg');
      frameKeys.push(`s3://${process.env.S3_BUCKET}/${frameKey}`);
    }
  } catch {}

  const finalMeta = { ...meta, jobId: id, video: `s3://${process.env.S3_BUCKET}/${key}`, images: frameKeys };
  await uploadFile(metaKey, Buffer.from(JSON.stringify(finalMeta, null, 2), 'utf8'), 'application/json');

  const safeCount = Number.isFinite(finalMeta.count)
    ? finalMeta.count
    : (finalMeta.by_class ? Object.values(finalMeta.by_class).reduce((a,b)=> a + (b|0), 0) : null);

  await updateJobDone({ id, count: safeCount ?? null, qutUsername });

  try { await fs.rm(tmpDir, { recursive: true, force: true }); } catch {}
}

async function pollLoop() {
  for (;;) {
    try {
      const { Messages } = await sqs.send(new ReceiveMessageCommand({
        QueueUrl: QUEUE_URL,
        MaxNumberOfMessages: 1,
        WaitTimeSeconds: 20,          // long polling
        VisibilityTimeout: 300        // 5 minutes; increase if your jobs run longer
      }));

      if (!Messages || Messages.length === 0) continue;

      for (const m of Messages) {
        const start = Date.now();
        let visExt = null;

        // Optional: extend visibility every N seconds for long jobs
        const extender = setInterval(async () => {
          try {
            await sqs.send(new ChangeMessageVisibilityCommand({
              QueueUrl: QUEUE_URL,
              ReceiptHandle: m.ReceiptHandle,
              VisibilityTimeout: 300
            }));
          } catch (e) { console.warn('visibility extend failed', e?.message); }
        }, 120000); // every 2 min

        try {
          await handleJob(m);
          await sqs.send(new DeleteMessageCommand({ QueueUrl: QUEUE_URL, ReceiptHandle: m.ReceiptHandle }));
        } catch (e) {
          console.error('job failed:', e);
          try {
            // mark error in DB (best-effort)
            const data = JSON.parse(m.Body);
            await updateJobError({ id: data.id, message: e.message, qutUsername });
          } catch {}
          // Do NOT delete — let SQS re-deliver (or DLQ after maxReceiveCount)
        } finally {
          clearInterval(extender);
          console.log('processed in', Math.round((Date.now()-start)/1000), 'sec');
        }
      }
    } catch (e) {
      console.error('poll error', e?.message || e);
      await new Promise(r => setTimeout(r, 2000));
    }
  }
}

pollLoop();
