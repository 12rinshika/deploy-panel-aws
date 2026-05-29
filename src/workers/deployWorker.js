import { Worker } from 'bullmq';
import mongoose from 'mongoose';
import { SSMClient, SendCommandCommand, GetCommandInvocationCommand } from '@aws-sdk/client-ssm';
import { LambdaClient, InvokeCommand } from '@aws-sdk/client-lambda';
import { NodeSSH } from 'node-ssh';
import 'dotenv/config';

import Deployment from '../models/Deployment.js';
import { redisConnection } from '../queue.js';

// ─── AWS SDK Clients ────────────────────────────────────────────────────────
const ssmClient = new SSMClient({
  region: process.env.AWS_REGION || 'ap-south-1',
  credentials: {
    accessKeyId: process.env.AWS_ACCESS_KEY_ID,
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
  },
});

const lambdaClient = new LambdaClient({
  region: process.env.AWS_REGION || 'ap-south-1',
  credentials: {
    accessKeyId: process.env.AWS_ACCESS_KEY_ID,
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
  },
});

// ─── MongoDB Connection ──────────────────────────────────────────────────────
await mongoose.connect(process.env.MONGODB_URI || 'mongodb://localhost:27017/deploy-panel');
console.log('[Worker] MongoDB connected.');

// ─── Helper: Add log entry to deployment ────────────────────────────────────
async function appendLog(deploymentId, message, level = 'info') {
  await Deployment.findByIdAndUpdate(deploymentId, {
    $push: { logs: { message, level, timestamp: new Date() } },
  });
  console.log(`[Worker][${level.toUpperCase()}] ${message}`);
}

// ─── Helper: Poll SSM command result ────────────────────────────────────────
async function waitForSSMCommand(instanceId, commandId, timeoutMs = 120000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 5000)); // poll every 5s
    try {
      const result = await ssmClient.send(
        new GetCommandInvocationCommand({ CommandId: commandId, InstanceId: instanceId })
      );
      if (result.Status === 'Success') return { success: true, output: result.StandardOutputContent };
      if (['Failed', 'TimedOut', 'Cancelled'].includes(result.Status)) {
        return { success: false, output: result.StandardErrorContent || result.Status };
      }
    } catch (_) {
      // InvocationDoesNotExist — command not yet registered, keep polling
    }
  }
  return { success: false, output: 'SSM command timed out.' };
}

// ─── Step 1: Run Docker container via AWS SSM SendCommand ───────────────────
async function runDockerOnEC2(deployment) {
  const { _id, clientName, domain, image } = deployment;
  const instanceId = process.env.EC2_INSTANCE_ID;

  // Derive a safe container name from client name
  const containerName = `client_${clientName.toLowerCase().replace(/\s+/g, '_')}`;

  // Nginx-based routing: pull image, run container, and write an nginx vhost config
  const shellCommands = [
    `docker pull ${image}`,
    `docker stop ${containerName} 2>/dev/null || true`,
    `docker rm ${containerName} 2>/dev/null || true`,
    `docker run -d --name ${containerName} --restart unless-stopped ${image}`,
    // Write nginx reverse proxy config for the custom domain
    `CONTAINER_IP=$(docker inspect -f '{{range.NetworkSettings.Networks}}{{.IPAddress}}{{end}}' ${containerName})`,
    `cat > /etc/nginx/sites-available/${domain} <<EOF
server {
    listen 80;
    server_name ${domain};
    location / {
        proxy_pass http://\$CONTAINER_IP:80;
        proxy_set_header Host \\$host;
        proxy_set_header X-Real-IP \\$remote_addr;
    }
}
EOF`,
    `ln -sf /etc/nginx/sites-available/${domain} /etc/nginx/sites-enabled/${domain}`,
    `nginx -t && systemctl reload nginx`,
    `echo "CONTAINER_ID=$(docker inspect -f '{{.Id}}' ${containerName})"`,
  ].join(' && ');

  await appendLog(_id, `Sending SSM command to EC2 instance ${instanceId} to deploy ${image}...`);

  const sendResult = await ssmClient.send(
    new SendCommandCommand({
      InstanceIds: [instanceId],
      DocumentName: 'AWS-RunShellScript',
      Parameters: { commands: [shellCommands] },
      Comment: `Deploy ${image} for ${clientName} on ${domain}`,
    })
  );

  const commandId = sendResult.Command.CommandId;
  await appendLog(_id, `SSM command dispatched (CommandId: ${commandId}). Waiting for completion...`);

  const result = await waitForSSMCommand(instanceId, commandId);

  if (!result.success) {
    throw new Error(`EC2 Docker deployment failed: ${result.output}`);
  }

  // Extract container ID from command output
  const match = result.output.match(/CONTAINER_ID=([a-f0-9]+)/);
  const containerId = match ? match[1].substring(0, 12) : 'unknown';

  await appendLog(_id, `Container started successfully. ID: ${containerId}`, 'success');
  return containerId;
}

// ─── Step 1 (alt): Run Docker via direct SSH if SSM not available ─────────────
async function runDockerViaSSH(deployment) {
  const { _id, clientName, domain, image } = deployment;
  const ssh = new NodeSSH();

  await ssh.connect({
    host: process.env.EC2_HOST,
    username: process.env.EC2_USER || 'ubuntu',
    privateKeyPath: process.env.EC2_KEY_PATH,
  });

  await appendLog(_id, `SSH connected to EC2 host ${process.env.EC2_HOST}.`);

  const containerName = `client_${clientName.toLowerCase().replace(/\s+/g, '_')}`;

  const commands = [
    `docker pull ${image}`,
    `docker stop ${containerName} 2>/dev/null || true`,
    `docker rm ${containerName} 2>/dev/null || true`,
    `docker run -d --name ${containerName} --restart unless-stopped ${image}`,
  ];

  for (const cmd of commands) {
    const result = await ssh.execCommand(cmd);
    if (result.stderr && !result.stderr.includes('No such container')) {
      await appendLog(_id, `[ssh] ${result.stderr}`, 'error');
    }
  }

  const idResult = await ssh.execCommand(
    `docker inspect -f '{{.Id}}' ${containerName}`
  );
  const containerId = idResult.stdout.trim().substring(0, 12);
  ssh.dispose();

  await appendLog(_id, `Container started via SSH. ID: ${containerId}`, 'success');
  return containerId;
}

// ─── Step 2: Invoke Lambda for post-deployment setup ────────────────────────
async function invokeLambda(deployment, containerId) {
  const { _id, clientName, domain, image } = deployment;
  const functionName = process.env.LAMBDA_FUNCTION_NAME || 'post-deployment-setup';

  await appendLog(_id, `Invoking Lambda function "${functionName}" for post-deployment setup...`);

  const payload = JSON.stringify({
    deploymentId: _id.toString(),
    clientName,
    domain,
    image,
    containerId,
    timestamp: new Date().toISOString(),
  });

  const response = await lambdaClient.send(
    new InvokeCommand({
      FunctionName: functionName,
      InvocationType: 'RequestResponse', // synchronous; use 'Event' for fire-and-forget
      Payload: Buffer.from(payload),
    })
  );

  const statusCode = response.StatusCode;
  const requestId = response.ResponseMetadata?.requestId || 'n/a';

  if (statusCode !== 200) {
    throw new Error(`Lambda invocation failed with status ${statusCode}`);
  }

  // Parse Lambda response body
  const responseBody = response.Payload
    ? JSON.parse(Buffer.from(response.Payload).toString())
    : {};

  await appendLog(
    _id,
    `Lambda invoked successfully. RequestId: ${requestId}. Response: ${JSON.stringify(responseBody)}`,
    'success'
  );

  return requestId;
}

// ─── Main Worker ─────────────────────────────────────────────────────────────
const worker = new Worker(
  'deployments',
  async (job) => {
    const { deploymentId } = job.data;
    const deployment = await Deployment.findById(deploymentId);

    if (!deployment) {
      throw new Error(`Deployment ${deploymentId} not found in database.`);
    }

    // Mark as Processing
    await Deployment.findByIdAndUpdate(deploymentId, { status: 'Processing' });
    await appendLog(deploymentId, 'Worker picked up job. Starting deployment pipeline...');

    try {
      // Step 1: Deploy Docker container on EC2
      // Use SSM (preferred, no open ports needed) or fall back to direct SSH
      let containerId;
      if (process.env.EC2_INSTANCE_ID) {
        containerId = await runDockerOnEC2(deployment);
      } else if (process.env.EC2_HOST) {
        containerId = await runDockerViaSSH(deployment);
      } else {
        throw new Error('Neither EC2_INSTANCE_ID nor EC2_HOST is configured.');
      }

      // Step 2: Trigger Lambda for post-deployment tasks
      const lambdaRequestId = await invokeLambda(deployment, containerId);

      // Mark as Completed
      await Deployment.findByIdAndUpdate(deploymentId, {
        status: 'Completed',
        containerId,
        lambdaRequestId,
        $push: {
          logs: {
            message: `Deployment pipeline completed. Container: ${containerId}`,
            level: 'success',
            timestamp: new Date(),
          },
        },
      });

      console.log(`[Worker] Deployment ${deploymentId} completed successfully.`);
    } catch (err) {
      // Mark as Failed with error message
      await Deployment.findByIdAndUpdate(deploymentId, {
        status: 'Failed',
        errorMessage: err.message,
        $push: {
          logs: {
            message: `Deployment failed: ${err.message}`,
            level: 'error',
            timestamp: new Date(),
          },
        },
      });

      console.error(`[Worker] Deployment ${deploymentId} failed:`, err.message);
      throw err; // re-throw so BullMQ can handle retries
    }
  },
  {
    connection: redisConnection,
    concurrency: 3, // process up to 3 deployments in parallel
  }
);

worker.on('completed', (job) => {
  console.log(`[Worker] Job ${job.id} completed.`);
});

worker.on('failed', (job, err) => {
  console.error(`[Worker] Job ${job.id} failed after all retries:`, err.message);
});

console.log('[Worker] Deployment worker started. Waiting for jobs...');
