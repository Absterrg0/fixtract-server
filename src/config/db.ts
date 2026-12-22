// src/config/db.ts
import mongoose from 'mongoose';
import dotenv from 'dotenv';

dotenv.config();

// Every Vercel instance opens its own pool, and the driver default of 100 lets a
// handful of instances exhaust the cluster's connection limit.
const CONNECT_OPTIONS: mongoose.ConnectOptions = {
  maxPoolSize: 5,
  minPoolSize: 0,
  maxIdleTimeMS: 10_000,
  // Vercel builds indexes once per deploy (scripts/migrate/ensureIndexes.ts).
  // Doing it here would repeat hundreds of commands on every cold start.
  autoIndex: !process.env.VERCEL,
  autoCreate: !process.env.VERCEL,
};

const connectDB = async () => {
  // Short-circuit: mongoose caches the connection and serializes concurrent connects,
  // so skip when already connected (1) or currently connecting (2).
  const state = mongoose.connection.readyState;
  if (state === mongoose.ConnectionStates.connected) return;
  if (state === mongoose.ConnectionStates.connecting) return;
  const mongoUri = process.env.MONGODB_URI || process.env.MONGO_URI;
  if (!mongoUri) {
    console.error('❌ MONGODB_URI or MONGO_URI is not defined in .env file');
    throw new Error('MONGODB_URI or MONGO_URI is not defined');
  }
  try {
    console.log('🟡 Connecting to MongoDB...');
    await mongoose.connect(mongoUri, CONNECT_OPTIONS);
    console.log('✅ MongoDB connected successfully!');
  } catch (error) {
    console.error('❌ MongoDB connection error:', (error as Error).message);
    // Re-throw so request handlers can surface a 5xx response instead of the process exiting
    throw error;
  }
};

export default connectDB;
