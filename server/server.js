require('dotenv').config();
if (process.env.USE_GOOGLE_DNS === 'true') {
  const dns = require('dns');
  // Optional local workaround for ISP DNS issues with MongoDB SRV records
  dns.setServers(['8.8.8.8', '8.8.4.4']);
}

const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const jwt = require('jsonwebtoken');
const { S3Client, PutObjectCommand } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
const { SNSClient, PublishCommand } = require('@aws-sdk/client-sns');

const Product = require('./models/Product');
const Sale = require('./models/Sale');
const User = require('./models/User');

const app = express();
const PORT = process.env.PORT || 5000;

const s3Client = (process.env.AWS_REGION && process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY)
  ? new S3Client({
      region: process.env.AWS_REGION,
      credentials: {
        accessKeyId: process.env.AWS_ACCESS_KEY_ID,
        secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
      },
    })
  : null;

const snsClient = (process.env.AWS_REGION && process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY)
  ? new SNSClient({
      region: process.env.AWS_REGION,
      credentials: {
        accessKeyId: process.env.AWS_ACCESS_KEY_ID,
        secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
      },
    })
  : null;

const LOW_STOCK_THRESHOLD = Number(process.env.LOW_STOCK_THRESHOLD || 10);

const sendLowStockAlert = async (product) => {
  if (!snsClient || !process.env.AWS_SNS_TOPIC_ARN) return;
  if (product.stock > LOW_STOCK_THRESHOLD) return;

  const isOut = product.stock <= 0;
  const subject = isOut
    ? `OUT OF STOCK Alert: ${product.name}`
    : `Low Stock Alert: ${product.name}`;
  const message = [
    `Inventory Alert (${isOut ? 'Out of Stock' : 'Low Stock'})`,
    `Product: ${product.name}`,
    `Category: ${product.category}`,
    `Remaining Stock: ${product.stock}`,
    `Price: ₹${product.price}`,
    `Time: ${new Date().toISOString()}`
  ].join('\n');

  try {
    await snsClient.send(new PublishCommand({
      TopicArn: process.env.AWS_SNS_TOPIC_ARN,
      Subject: subject.slice(0, 100),
      Message: message,
    }));
  } catch (err) {
    console.error('SNS low-stock alert failed:', err.message);
  }
};

if (!process.env.MONGODB_URI) {
  console.error('❌ Missing MONGODB_URI environment variable.');
}
if (!process.env.JWT_SECRET) {
  console.error('❌ Missing JWT_SECRET environment variable.');
}

const allowedOrigins = process.env.FRONTEND_URL
  ? process.env.FRONTEND_URL.split(',').map(url => url.trim().replace(/\/$/, '')).filter(Boolean)
  : null;

// Middleware
app.use(cors({
  origin: (origin, callback) => {
    if (!origin || !allowedOrigins) return callback(null, true);
    const normalizedOrigin = origin.replace(/\/$/, '');
    if (allowedOrigins.includes(normalizedOrigin)) {
      return callback(null, true);
    }
    return callback(null, false);
  },
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
  credentials: true
}));
app.use(express.json());
// Health check route
app.get('/', (req, res) => {
  res.json({
    status: 'online',
    message: 'Inventory Management API is running',
    database: mongoose.connection.readyState === 1 ? 'connected' : 'disconnected'
  });
});

// Log all requests for debugging
app.use((req, res, next) => {
  console.log(`${req.method} ${req.url}`);
  next();
});

// MongoDB Connection & Default Admin Seeder
const ensureDefaultAdmin = async () => {
  try {
    const existingAdmin = await User.findOne({ role: 'admin' });
    if (!existingAdmin) {
      const adminUser = new User({
        username: 'Admin',
        email: 'admin@gmail.com',
        password: 'admin',
        role: 'admin'
      });
      await adminUser.save();
      console.log('✅ Default admin created (admin@gmail.com)');
    }
  } catch (err) {
    console.error('Default admin seed error:', err.message);
  }
};

if (process.env.MONGODB_URI) {
  mongoose.connect(process.env.MONGODB_URI)
    .then(async () => {
      console.log('✅ Connected to MongoDB Atlas');
      await ensureDefaultAdmin();
    })
    .catch(err => console.error('❌ MongoDB connection error:', err));
}

// Auth Middleware
const authMiddleware = (req, res, next) => {
  const token = req.header('Authorization')?.split(' ')[1];
  if (!token) return res.status(401).json({ message: 'No token, authorization denied' });

  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    req.user = decoded;
    next();
  } catch (err) {
    res.status(401).json({ message: 'Token is not valid' });
  }
};

const adminMiddleware = (req, res, next) => {
  if (req.user && req.user.role === 'admin') {
    next();
  } else {
    res.status(403).json({ message: 'Access denied: Admin only' });
  }
};

// ─── Auth Routes ─────────────────────────────────────────────────────────────

app.post('/api/auth/signup', async (req, res) => {
  try {
    const { username, email, password, role } = req.body;
    let user = await User.findOne({ email });
    if (user) return res.status(400).json({ message: 'User already exists' });

    // Strict RBAC: Only one admin allowed
    if (role === 'admin') {
      const adminExists = await User.findOne({ role: 'admin' });
      if (adminExists) {
        return res.status(400).json({ message: 'An administrative account already exists. Only one admin is permitted.' });
      }
    }

    user = new User({ username, email, password, role: role || 'worker' });
    await user.save();

    const token = jwt.sign({ id: user._id, role: user.role }, process.env.JWT_SECRET, { expiresIn: '7d' });
    res.status(201).json({ token, user: { id: user._id, username, email, role: user.role } });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

app.post('/api/auth/login', async (req, res) => {
  try {
    const { email, password, role } = req.body;
    const user = await User.findOne({ email });
    if (!user) return res.status(400).json({ message: 'Incorrect email or password.' });

    if (role && user.role !== role) {
      return res.status(400).json({ message: 'Please select the correct role for this account.' });
    }

    const isMatch = await user.comparePassword(password);
    if (!isMatch) return res.status(400).json({ message: 'Incorrect email or password.' });

    const token = jwt.sign({ id: user._id, role: user.role }, process.env.JWT_SECRET, { expiresIn: '7d' });
    res.json({ token, user: { id: user._id, username: user.username, email, role: user.role } });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// Stock view endpoint — limited fields for worker role
app.get('/api/stock-view', authMiddleware, async (req, res) => {
  try {
    const products = await Product.find({}, 'name description category stock status price -_id').sort({ name: 1 });
    res.json(products);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// ─── API Routes ──────────────────────────────────────────────────────────────

// GET /api/data  — fetch all products + sales in one call
app.get('/api/data', authMiddleware, async (req, res) => {
  try {
    const products = await Product.find().sort({ id: 1 });
    const sales    = await Sale.find().sort({ date: -1 });
    res.json({ products, sales });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// ── Products ──────────────────────────────────────────────────────────────────

app.get('/api/products', authMiddleware, async (req, res) => {
  try {
    const products = await Product.find().sort({ id: 1 });
    res.json(products);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

app.post('/api/products', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const product = new Product(req.body);
    await product.save();
    await sendLowStockAlert(product);
    res.status(201).json(product);
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

app.put('/api/products/:id', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    // Convert param to Number so it matches the schema field type
    const product = await Product.findOneAndUpdate(
      { id: Number(req.params.id) },
      req.body,
      { new: true }
    );
    if (!product) return res.status(404).json({ message: 'Product not found' });
    await sendLowStockAlert(product);
    res.json(product);
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

app.delete('/api/products/:id', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    const product = await Product.findOneAndDelete({ id: Number(req.params.id) });
    if (!product) return res.status(404).json({ message: 'Product not found' });
    res.json({ message: 'Product deleted' });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// ── S3 Image Upload ───────────────────────────────────────────────────────────

app.post('/api/upload-url', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    if (!s3Client || !process.env.AWS_S3_BUCKET) {
      return res.status(500).json({ message: 'AWS S3 is not configured on the server' });
    }
    const { fileName, fileType } = req.body;
    if (!fileName || !fileType || !fileType.startsWith('image/')) {
      return res.status(400).json({ message: 'Please provide a valid image fileName and fileType' });
    }

    const safeName = fileName.replace(/[^a-zA-Z0-9._-]/g, '_');
    const key = `products/${Date.now()}-${safeName}`;

    const command = new PutObjectCommand({
      Bucket: process.env.AWS_S3_BUCKET,
      Key: key,
      ContentType: fileType,
    });

    const uploadUrl = await getSignedUrl(s3Client, command, { expiresIn: 60 });
    const imageUrl = `https://${process.env.AWS_S3_BUCKET}.s3.${process.env.AWS_REGION}.amazonaws.com/${key}`;

    res.json({ uploadUrl, imageUrl });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

app.post('/api/alerts/test', authMiddleware, adminMiddleware, async (req, res) => {
  try {
    if (!snsClient || !process.env.AWS_SNS_TOPIC_ARN) {
      return res.status(500).json({ message: 'AWS SNS is not configured on the server' });
    }
    await snsClient.send(new PublishCommand({
      TopicArn: process.env.AWS_SNS_TOPIC_ARN,
      Subject: 'Inventory System: Test SNS Alert',
      Message: `Your AWS SNS low-stock alert integration is working!\nTime: ${new Date().toISOString()}`,
    }));
    res.json({ message: 'Test alert sent via AWS SNS' });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// ── Sales ─────────────────────────────────────────────────────────────────────

app.get('/api/sales', authMiddleware, async (req, res) => {
  try {
    const sales = await Sale.find().sort({ date: -1 });
    res.json(sales);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

app.post('/api/sales', authMiddleware, async (req, res) => {
  try {
    const sale = new Sale(req.body);
    await sale.save();
    res.status(201).json(sale);
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
});

// ─── Start ────────────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`🚀 Server running on http://localhost:${PORT}`);
});
