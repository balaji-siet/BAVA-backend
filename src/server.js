process.env.UV_THREADPOOL_SIZE = process.env.UV_THREADPOOL_SIZE || '16';
require('dotenv').config();

const cluster = require('cluster');
const os = require('os');

if (process.env.USE_CLUSTER === 'true') {
  if (cluster.isPrimary || cluster.isMaster) {
    const numWorkers = parseInt(process.env.WORKER_COUNT || '2', 10);
    console.log(`============================================================`);
    console.log(`SRI SHAKTHI SMART MESS — MULTI-PROCESS CLUSTER MASTER (${process.pid})`);
    console.log(`CPU Cores Available: ${os.cpus().length} | Forking ${numWorkers} Optimal Workers...`);
    console.log(`============================================================`);

    for (let i = 0; i < numWorkers; i++) {
      cluster.fork();
    }

    cluster.on('exit', (worker, code, signal) => {
      console.log(`[CLUSTER] Worker ${worker.process.pid} exited (code: ${code}, signal: ${signal}). Respawning...`);
      cluster.fork();
    });
    return;
  }
}

const express = require('express');
const cors = require('cors');
const http = require('http');
const { Server } = require('socket.io');

const { connectMongoDB, getMongoError } = require('./config/mongodb');

const apiRouter = require('./routes/api');
const notificationService = require('./services/notificationService');

const app = express();
// Trust Render's single reverse proxy so req.ip reflects real client IP for rate limiting
app.set('trust proxy', 1);
const server = http.createServer(app);
const allowedOrigins = process.env.ALLOWED_ORIGINS 
  ? process.env.ALLOWED_ORIGINS.split(',') 
  : ['http://localhost:8081', 'https://bava-smart-mess.vercel.app', 'http://localhost:19006'];

const io = new Server(server, {
  maxHttpBufferSize: 64 * 1024,
  cors: {
    origin: (origin, callback) => {
      if (!origin || (origin && origin.match(/^https?:\/\/(?:localhost|127\.0\.0\.1)(:\d+)?$/)) || allowedOrigins.includes(origin) || process.env.NODE_ENV !== 'production') {
        callback(null, true);
      } else {
        callback(new Error('CORS policy violation for WebSocket connection.'));
      }
    },
    methods: ['GET', 'POST']
  }
});

app.set('io', io);
global.__smartMessIo = io;

const PORT = process.env.PORT || 5000;

const helmet = require('helmet');
const morgan = require('morgan');
const compression = require('compression');

app.use(compression());
app.use(helmet());
// Disable Express ETags globally so Android OkHttp never reuses stale 304 responses on mutable API routes.
app.set('etag', false);
if (process.env.ENABLE_MORGAN === 'true') {
  app.use(morgan('dev'));
}

const corsOptions = {
  origin: (origin, callback) => {
    // Allow requests with no origin (mobile apps, curl, etc.)
    if (!origin) {
      return callback(null, true);
    }
    // Allow all localhost origins (any port) for development
    if (origin.match(/^https?:\/\/(?:localhost|127\.0\.0\.1)(:\d+)?$/)) {
      return callback(null, true);
    }
    // Allow configured origins
    if (allowedOrigins.includes(origin)) {
      return callback(null, true);
    }
    // In non-production, allow everything
    if (process.env.NODE_ENV !== 'production') {
      return callback(null, true);
    }
    callback(new Error('CORS policy: Access denied for this origin.'));
  },
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: [
    'Content-Type',
    'Authorization',
    'Bypass-Tunnel-Reminder',
    'X-SmartMess-Device-Token',
    'X-SmartMess-Meal-Password',
    'X-Operation-Id'
  ],
  credentials: true
};

const path = require('path');

const { sanitizeInput } = require('./middleware/sanitize');

app.use(cors(corsOptions));
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ limit: '10mb', extended: true }));
app.use(sanitizeInput);
app.use('/uploads', express.static(path.join(__dirname, '../uploads')));

const mongoose = require('mongoose');

// Required Root Health Routes
app.get('/', (req, res) => {
  const isConnected = mongoose.connection.readyState === 1;
  const errorReason = getMongoError();

  if (isConnected) {
    res.status(200).json({
      status: 'healthy',
      server: 'SMART MESS Backend',
      database: 'connected'
    });
  } else {
    res.status(200).json({
      status: 'healthy',
      server: 'SMART MESS Backend',
      database: 'disconnected',
      reason: errorReason || 'MongoDB Atlas connection in progress or unreachable'
    });
  }
});

app.get('/health', (req, res) => {
  const isConnected = mongoose.connection.readyState === 1;
  const errorReason = getMongoError();

  if (isConnected) {
    res.status(200).json({
      status: 'healthy',
      server: 'SMART MESS Backend',
      database: 'connected'
    });
  } else {
    res.status(200).json({
      status: 'healthy',
      server: 'SMART MESS Backend',
      database: 'disconnected',
      reason: errorReason || 'MongoDB Atlas connection in progress or unreachable'
    });
  }
});

// API Routes — strictly disable client/proxy caching for dynamic mutable state
app.use('/api', (req, res, next) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  next();
});
app.use('/api', apiRouter);

// Global error handler: never leak stack traces in production
app.use((err, req, res, next) => {
  const status = err.status || err.statusCode || 500;
  if (process.env.NODE_ENV === 'production') {
    return res.status(status).json({ error: status >= 500 ? 'Internal server error.' : (err.message || 'Request failed.') });
  }
  return res.status(status).json({ error: err.message || 'Internal server error.', stack: err.stack });
});

// Global Error Handler
app.use((err, req, res, next) => {
  console.error('Unhandled server error:', err.stack || err);
  if (err.type === 'entity.too.large' || err.status === 413 || err.statusCode === 413) {
    return res.status(413).json({ error: 'Photo is too large. Please choose an image under 5 MB.' });
  }
  if (err.status || err.statusCode) {
    return res.status(err.status || err.statusCode).json({ error: err.message || 'Request failed' });
  }
  res.status(500).json({ error: 'Internal Server Error' });
});

notificationService.initializeSchedules();

// Periodic 60-second check for dynamic meal reservation cut-offs and automatic SMS dispatches
const { checkCutoffsAndSendSMS } = require('./controllers/mealSettingsController');
setInterval(() => {
  checkCutoffsAndSendSMS();
}, 60000);

// Self-ping every 14 minutes to prevent Render free-tier cold starts
if (process.env.NODE_ENV === 'production' || process.env.RENDER) {
  const https = require('https');
  setInterval(() => {
    https.get('https://bava-backend.onrender.com/health', (res) => {
      console.log(`[KEEPALIVE PING] Status: ${res.statusCode}`);
    }).on('error', (err) => {
      console.warn(`[KEEPALIVE PING FAILED]:`, err.message);
    });
  }, 14 * 60 * 1000); // 14 minutes
}

const jwt = require('jsonwebtoken');
const { getJwtSecret, isTokenVersionValid } = require('./middleware/auth');
const { disconnectUserSockets } = require('./utils/socketUtils');

io.use(async (socket, next) => {
  try {
    const authHeader = socket.handshake.headers?.authorization;
    const rawToken =
      socket.handshake.auth?.token ||
      (typeof authHeader === 'string' && authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : null);
    if (rawToken) {
      const decoded = jwt.verify(rawToken, getJwtSecret(), { algorithms: ['HS256'] });
      const role = typeof decoded.role === 'string' ? decoded.role.toLowerCase().trim() : '';
      const tvOk = await isTokenVersionValid(decoded, role);
      if (tvOk) {
        const uid = decoded.studentId || decoded.supervisorId || decoded.id;
        if (uid) {
          socket.data.userId = String(uid);
        }
        if (role === 'supervisor' || role === 'admin' || role === 'manager') {
          socket.data.isSupervisor = true;
          socket.data.role = role;
        }
      }
    }
  } catch {
    // Allow unauthenticated sockets to connect without joining privileged rooms
  }
  next();
});

io.on('connection', (socket) => {
  if (socket.data && socket.data.userId) {
    socket.join(`user:${socket.data.userId}`);
  }
  if (socket.data && socket.data.isSupervisor) {
    socket.join('supervisors');
  }
  console.log(`WebSocket client connected: ${socket.id}`);
  socket.on('disconnect', () => {
    console.log(`WebSocket client disconnected: ${socket.id}`);
  });
});

app.set('disconnectUserSockets', disconnectUserSockets);

// Safe process-level crash & unhandled rejection guards (zero secret logging)
process.on('unhandledRejection', (reason) => {
  const msg = reason instanceof Error ? reason.message : String(reason);
  console.error('[UNHANDLED_REJECTION]', msg);
});

process.on('uncaughtException', (err) => {
  console.error('[UNCAUGHT_EXCEPTION]', err && err.message ? err.message : String(err));
  const forceExit = setTimeout(() => process.exit(1), 5000);
  forceExit.unref?.();
  try {
    server.close(() => {
      mongoose.connection.close(false).finally(() => process.exit(1));
    });
  } catch {
    process.exit(1);
  }
});

// Connect to MongoDB and then start Server
(async () => {
  await connectMongoDB();

  const httpServer = server.listen(PORT, '0.0.0.0', () => {
    console.log(`============================================================`);
    console.log(`SRI Shakthi Smart Mess server is running on port ${PORT}`);
    console.log(`Bound to host: 0.0.0.0`);
    console.log(`Env Mode: ${process.env.NODE_ENV || 'development'}`);
    console.log(`API base URL: http://0.0.0.0:${PORT}/api`);
    console.log(`============================================================`);
  });

  httpServer.keepAliveTimeout = 65000;
  httpServer.headersTimeout = 66000;

  // Graceful shutdown handling for Render deployments
  const gracefulShutdown = async (signal) => {
    console.log(`\n[SHUTDOWN] Received ${signal}. Starting graceful shutdown...`);
    httpServer.close(async () => {
      console.log('[SHUTDOWN] HTTP server closed.');
      try {
        await mongoose.connection.close(false);
        console.log('[SHUTDOWN] MongoDB connection closed.');
        process.exit(0);
      } catch (err) {
        console.error('[SHUTDOWN ERROR] Error closing MongoDB:', err);
        process.exit(1);
      }
    });

    // Force close after 10s if graceful shutdown hangs
    setTimeout(() => {
      console.error('[SHUTDOWN FORCE] Forcing process exit after 10s timeout.');
      process.exit(1);
    }, 10000);
  };

  process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
  process.on('SIGINT', () => gracefulShutdown('SIGINT'));
})();
