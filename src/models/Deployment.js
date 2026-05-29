import mongoose from 'mongoose';

const deploymentSchema = new mongoose.Schema(
  {
    clientName: {
      type: String,
      required: true,
      trim: true,
    },
    domain: {
      type: String,
      required: true,
      trim: true,
      lowercase: true,
    },
    image: {
      type: String,
      required: true,
      trim: true,
    },
    status: {
      type: String,
      enum: ['Pending', 'Processing', 'Completed', 'Failed'],
      default: 'Pending',
    },
    logs: [
      {
        timestamp: { type: Date, default: Date.now },
        message: String,
        level: { type: String, enum: ['info', 'error', 'success'], default: 'info' },
      },
    ],
    containerId: String,
    lambdaRequestId: String,
    errorMessage: String,
  },
  {
    timestamps: true,
  }
);

const Deployment = mongoose.model('Deployment', deploymentSchema);
export default Deployment;
