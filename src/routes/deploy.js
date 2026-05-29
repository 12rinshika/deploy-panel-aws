import express from 'express';
import Deployment from '../models/Deployment.js';
import { deployQueue } from '../queue.js';

const router = express.Router();

/**
 * POST /api/deploy
 * Accepts deployment form data, saves to MongoDB as "Pending",
 * pushes job to BullMQ queue, responds immediately with 200.
 */
router.post('/deploy', async (req, res) => {
  try {
    const { clientName, domain, image } = req.body;

    // Validate required fields
    if (!clientName || !domain || !image) {
      return res.status(400).json({
        success: false,
        message: 'clientName, domain, and image are required.',
      });
    }

    // Save deployment record to MongoDB with "Pending" status
    const deployment = await Deployment.create({
      clientName: clientName.trim(),
      domain: domain.trim().toLowerCase(),
      image: image.trim(),
      status: 'Pending',
      logs: [{ message: 'Deployment request received.', level: 'info' }],
    });

    // Push job to BullMQ background queue
    await deployQueue.add(
      'deploy',
      {
        deploymentId: deployment._id.toString(),
        clientName: deployment.clientName,
        domain: deployment.domain,
        image: deployment.image,
      },
      { jobId: deployment._id.toString() }
    );

    // Respond immediately — worker runs in background
    return res.status(200).json({
      success: true,
      message: 'Deployment queued successfully.',
      deploymentId: deployment._id,
    });
  } catch (err) {
    console.error('[POST /api/deploy] Error:', err);
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
});

/**
 * GET /api/status/:id
 * Returns current deployment status (polled by React frontend).
 */
router.get('/status/:id', async (req, res) => {
  try {
    const deployment = await Deployment.findById(req.params.id).lean();

    if (!deployment) {
      return res.status(404).json({ success: false, message: 'Deployment not found.' });
    }

    return res.status(200).json({
      success: true,
      deployment: {
        id: deployment._id,
        clientName: deployment.clientName,
        domain: deployment.domain,
        image: deployment.image,
        status: deployment.status,
        logs: deployment.logs,
        containerId: deployment.containerId,
        lambdaRequestId: deployment.lambdaRequestId,
        errorMessage: deployment.errorMessage,
        createdAt: deployment.createdAt,
        updatedAt: deployment.updatedAt,
      },
    });
  } catch (err) {
    console.error('[GET /api/status/:id] Error:', err);
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
});

/**
 * GET /api/deployments
 * Returns all deployments for the dashboard overview.
 */
router.get('/deployments', async (req, res) => {
  try {
    const deployments = await Deployment.find()
      .sort({ createdAt: -1 })
      .limit(20)
      .lean();

    return res.status(200).json({ success: true, deployments });
  } catch (err) {
    console.error('[GET /api/deployments] Error:', err);
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
});

export default router;
