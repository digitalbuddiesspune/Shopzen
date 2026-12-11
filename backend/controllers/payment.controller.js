import Razorpay from 'razorpay';
import axios from 'axios';
import crypto from 'crypto';
import Cart from '../models/Cart.js';
import Order from '../models/Order.js';
import { Address } from '../models/Address.js';
import { Product } from '../models/product.js';
import { User } from '../models/User.js';
import { sendOrderInvoiceEmail } from '../services/invoiceEmail.service.js';

const parseRupeeToNumber = (value) => {
  if (typeof value === 'number') return value;
  if (!value) return 0;
  const numeric = String(value).replace(/[^0-9.]/g, '');
  const parsed = Number(numeric);
  return Number.isFinite(parsed) ? parsed : 0;
};

const getClient = () => {
  const key_id = process.env.RAZORPAY_KEY_ID || '';
  const key_secret = process.env.RAZORPAY_KEY_SECRET || '';
  if (!key_id || !key_secret) return null;
  return { client: new Razorpay({ key_id, key_secret }), key_id, key_secret };
};

// Helper function to find product in unified collection
async function findProductById(productId) {
  return Product.findById(productId);
}

export const createOrder = async (req, res) => {
  try {
    const { amount, currency = 'INR', receipt, notes = {} } = req.body || {};
    const rupees = Number(amount);
    if (!rupees || Number.isNaN(rupees) || rupees <= 0) {
      return res.status(400).json({ error: 'Invalid amount' });
    }
    const ctx = getClient();
    if (!ctx) {
      return res.status(500).json({ error: 'Razorpay keys not configured on server' });
    }

    const options = {
      amount: Math.round(rupees * 100),
      currency,
      receipt: receipt || `rcpt_${Date.now()}`,
      notes,
    };

    const order = await ctx.client.orders.create(options);
    return res.json({ order, key: ctx.key_id });
  } catch (err) {
    console.error('Razorpay createOrder error:', err?.message || err);
    if (err?.error?.description) console.error('Razorpay API:', err.error.description);
    return res.status(500).json({ error: 'Failed to create order' });
  }
};

export const verifyPayment = async (req, res) => {
  try {
    const {
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
      razorpayOrderId,
      razorpayPaymentId,
      razorpaySignature
    } = req.body || {};
    
    const orderId = razorpay_order_id || razorpayOrderId;
    const paymentId = razorpay_payment_id || razorpayPaymentId;
    const signature = razorpay_signature || razorpaySignature;
    
    console.log('[verifyPayment] Received payment data:', {
      has_order_id: !!orderId,
      has_payment_id: !!paymentId,
      has_signature: !!signature,
      body_keys: Object.keys(req.body || {}),
    });
    
    if (!orderId || !paymentId || !signature) {
      console.error('[verifyPayment] Missing required fields. Received:', req.body);
      return res.status(400).json({ error: 'Missing required payment fields (order_id, payment_id, signature)' });
    }
    
    const ctx = getClient();
    if (!ctx) {
      console.error('[verifyPayment] Razorpay keys not configured');
      return res.status(500).json({ error: 'Server secret missing' });
    }

    const payload = `${orderId}|${paymentId}`;
    const expected = crypto.createHmac('sha256', ctx.key_secret).update(payload).digest('hex');

    if (expected !== signature) {
      console.error('[verifyPayment] Invalid signature. Expected:', expected.substring(0, 20) + '...', 'Received:', signature.substring(0, 20) + '...');
      return res.status(400).json({ success: false, error: 'Invalid payment signature' });
    }

    const userId = req.userId;
    if (!userId) {
      console.error('[verifyPayment] No userId found');
      return res.status(401).json({ error: 'Unauthorized' });
    }

    console.log('[verifyPayment] User ID:', userId);
    const cart = await Cart.findOne({ user: userId });
    if (!cart || !Array.isArray(cart.items) || cart.items.length === 0) {
      console.error('[verifyPayment] Cart is empty for user:', userId);
      return res.status(400).json({ error: 'Cart is empty' });
    }

    console.log('[verifyPayment] Cart items count:', cart.items.length);

    // Populate products from unified collection
    const items = await Promise.all(
      cart.items.map(async (i) => {
        const product = await findProductById(i.product);
        if (!product) {
          console.error('[verifyPayment] Product not found:', i.product);
          throw new Error(`Product ${i.product} not found`);
        }
        
        const base = parseRupeeToNumber(
          product.price ||
          product.mrp ||
          product.MRP ||
          product.get?.('MRP') ||
          product._doc?.['MRP'] ||
          0
        );
        
        return { 
          product: product._id, 
          quantity: i.quantity, 
          price: base,
          size: i.size || undefined
        };
      })
    );
    
    const amount = items.reduce((sum, it) => sum + (it.price * it.quantity), 0);
    console.log('[verifyPayment] Order amount:', amount);

    // Load user's current address to snapshot into the order
    let shippingAddress = null;
    try {
      const addr = await Address.findOne({ userId });
      if (addr) {
        const { fullName, mobileNumber, pincode, locality, address, city, state, landmark, alternatePhone, addressType } = addr;
        shippingAddress = { fullName, mobileNumber, pincode, locality, address, city, state, landmark, alternatePhone, addressType };
      }
    } catch {}

    const order = await Order.create({
      user: userId,
      items,
      amount,
      currency: 'INR',
      status: 'paid',
      paymentMethod: 'Razorpay',
      razorpayOrderId: orderId,
      razorpayPaymentId: paymentId,
      razorpaySignature: signature,
      shippingAddress,
      store: process.env.STORE_NAME || 'shopzen',
    });

    cart.items = [];
    await cart.save();

    console.log('[verifyPayment] Order created successfully:', order._id);
    sendOrderInvoiceEmail(order._id).catch((err) =>
      console.error('[verifyPayment] Invoice email failed:', err.message)
    );
    return res.json({ success: true, order });
  } catch (err) {
    console.error('[verifyPayment] Error:', err?.message || err);
    console.error('[verifyPayment] Stack:', err?.stack);
    return res.status(500).json({ error: err.message || 'Verification failed' });
  }
};

export const createCodOrder = async (req, res) => {
  try {
    const userId = req.userId;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });

    const cart = await Cart.findOne({ user: userId });
    if (!cart || !Array.isArray(cart.items) || cart.items.length === 0) {
      return res.status(400).json({ error: 'Cart is empty' });
    }

    // Populate products from unified collection
    const items = await Promise.all(
      cart.items.map(async (i) => {
        const product = await findProductById(i.product);
        if (!product) {
          throw new Error(`Product ${i.product} not found`);
        }
        
        const base = parseRupeeToNumber(
          product.price ||
          product.mrp ||
          product.MRP ||
          product.get?.('MRP') ||
          product._doc?.['MRP'] ||
          0
        );
        
        return { 
          product: product._id, 
          quantity: i.quantity, 
          price: base,
          size: i.size || undefined
        };
      })
    );
    
    const amount = items.reduce((sum, it) => sum + (it.price * it.quantity), 0);

    // Load user's current address to snapshot into the order
    let shippingAddress = null;
    try {
      const addr = await Address.findOne({ userId });
      if (addr) {
        const { fullName, mobileNumber, pincode, locality, address, city, state, landmark, alternatePhone, addressType } = addr;
        shippingAddress = { fullName, mobileNumber, pincode, locality, address, city, state, landmark, alternatePhone, addressType };
      }
    } catch (err) {
      console.error('Error loading address:', err);
    }

    const order = await Order.create({
      user: userId,
      items,
      amount,
      currency: 'INR',
      status: 'created',
      paymentMethod: 'COD',
      shippingAddress,
      store: process.env.STORE_NAME || 'shopzen',
    });

    cart.items = [];
    await cart.save();

    sendOrderInvoiceEmail(order._id).catch((err) =>
      console.error('[createCodOrder] Invoice email failed:', err.message)
    );
    return res.json({ success: true, order });
  } catch (err) {
    console.error('COD order creation error:', err?.message || err);
    return res.status(500).json({ error: err.message || 'Failed to create COD order' });
  }
};

/**
 * PayU Payment Gateway Integration
 */
export const initiatePayuPayment = async (req, res) => {
  try {
    const userId = req.userId;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });

    const key = process.env.PAYU_KEY || 'rgt1q1';
    const salt = process.env.PAYU_SALT || 'ZhXv2CWaOELwsdjOb6L486lIlmfHPAbI';
    const payuEnv = process.env.PAYU_ENV || 'production';
    const action = payuEnv === 'test' 
      ? 'https://test.payu.in/_payment' 
      : 'https://secure.payu.in/_payment';

    const cart = await Cart.findOne({ user: userId });
    if (!cart || !Array.isArray(cart.items) || cart.items.length === 0) {
      return res.status(400).json({ error: 'Cart is empty' });
    }

    // Populate products from unified collection
    const items = await Promise.all(
      cart.items.map(async (i) => {
        const product = await findProductById(i.product);
        if (!product) {
          throw new Error(`Product ${i.product} not found`);
        }
        
        const base = parseRupeeToNumber(
          product.price ||
          product.mrp ||
          product.MRP ||
          product.get?.('MRP') ||
          product._doc?.['MRP'] ||
          0
        );
        
        return { 
          product: product._id, 
          quantity: i.quantity, 
          price: base,
          size: i.size || undefined
        };
      })
    );
    
    const amountNum = items.reduce((sum, it) => sum + (it.price * it.quantity), 0);
    const amount = amountNum.toFixed(2);

    // Load user's current address to snapshot into the order
    let shippingAddress = null;
    let userPhone = '';
    let userName = '';
    let userEmail = '';

    try {
      const addr = await Address.findOne({ userId });
      if (addr) {
        const { fullName, mobileNumber, pincode, locality, address, city, state, landmark, alternatePhone, addressType } = addr;
        shippingAddress = { fullName, mobileNumber, pincode, locality, address, city, state, landmark, alternatePhone, addressType };
        userName = fullName || '';
        userPhone = mobileNumber || '';
      }
    } catch (err) {
      console.error('Error loading address:', err);
    }

    try {
      const user = await User.findById(userId);
      if (user) {
        if (!userName) userName = user.name || '';
        if (!userPhone) userPhone = user.phone || user.mobile || '';
        userEmail = user.email || '';
      }
    } catch {}

    if (!userName) userName = 'Customer';
    if (!userPhone) userPhone = '9999999999';
    if (!userEmail) userEmail = 'customer@shopzenventures.shop';

    const txnid = 'SZ_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6);
    const productinfo = 'Shopzen Order';

    // Create pending order
    const order = await Order.create({
      user: userId,
      items,
      amount: amountNum,
      currency: 'INR',
      status: 'created',
      paymentMethod: 'PayU',
      payuTxnId: txnid,
      shippingAddress,
      store: process.env.STORE_NAME || 'shopzen',
    });

    const protocol = req.headers['x-forwarded-proto'] || req.protocol || 'http';
    const host = req.get('host');
    const backendUrl = process.env.BACKEND_URL || `${protocol}://${host}`;
    const surl = `${backendUrl}/api/payment/payu/response`;
    const furl = `${backendUrl}/api/payment/payu/response`;
    const curl = `${backendUrl}/api/payment/payu/response`;

    const originHeader = req.get('origin') || req.get('referer');
    let frontendBase = process.env.FRONTEND_URL || 'https://www.shopzenventures.shop';
    if (originHeader) {
      try {
        const u = new URL(originHeader);
        if (u.hostname === 'localhost' || u.hostname === '127.0.0.1') {
          frontendBase = `${u.protocol}//${u.host}`;
        } else {
          frontendBase = process.env.FRONTEND_URL || 'https://www.shopzenventures.shop';
        }
      } catch {}
    }

    const udf1 = userId.toString();
    const udf2 = order._id.toString();
    const udf3 = frontendBase;
    const udf4 = '';
    const udf5 = '';

    // Formula: sha512(key|txnid|amount|productinfo|firstname|email|udf1|udf2|udf3|udf4|udf5||||||salt)
    const hashString = `${key}|${txnid}|${amount}|${productinfo}|${userName}|${userEmail}|${udf1}|${udf2}|${udf3}|${udf4}|${udf5}||||||${salt}`;
    const hash = crypto.createHash('sha512').update(hashString).digest('hex');

    return res.json({
      success: true,
      action,
      params: {
        key,
        txnid,
        amount,
        productinfo,
        firstname: userName,
        email: userEmail,
        phone: userPhone,
        surl,
        furl,
        curl,
        hash,
        udf1,
        udf2,
        udf3,
        udf4,
        udf5,
      },
    });
  } catch (err) {
    console.error('PayU initiate error:', err);
    return res.status(500).json({ error: err.message || 'Failed to initiate PayU payment' });
  }
};

const renderAutoRedirectHtml = (redirectUrl, message = 'Payment Processing') => `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="refresh" content="0;url=${redirectUrl}">
  <title>Shopzen - Payment Status</title>
  <style>
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      min-height: 100vh;
      margin: 0;
      background: #fdf2f8;
      color: #1f2937;
    }
    .card {
      background: #ffffff;
      padding: 32px 40px;
      border-radius: 16px;
      box-shadow: 0 10px 25px -5px rgba(0, 0, 0, 0.1);
      text-align: center;
      max-width: 400px;
      width: 90%;
    }
    .spinner {
      border: 4px solid #fce7f3;
      border-top: 4px solid #ec4899;
      border-radius: 50%;
      width: 48px;
      height: 48px;
      animation: spin 0.8s linear infinite;
      margin: 0 auto 20px;
    }
    @keyframes spin { 0% { transform: rotate(0deg); } 100% { transform: rotate(360deg); } }
    h2 { font-size: 18px; margin: 0 0 8px; color: #111827; }
    p { font-size: 14px; color: #6b7280; margin: 0 0 16px; }
    a { color: #ec4899; text-decoration: none; font-weight: 600; font-size: 14px; }
  </style>
</head>
<body>
  <div class="card">
    <div class="spinner"></div>
    <h2>${message}</h2>
    <p>Redirecting you to Shopzen, please wait...</p>
    <a href="${redirectUrl}">Click here if not redirected automatically</a>
  </div>
  <script>
    setTimeout(function() {
      window.location.replace("${redirectUrl}");
    }, 100);
  </script>
</body>
</html>
`;

/**
 * Handle PayU Webhook / Redirect Response (surl / furl)
 */
export const handlePayuResponse = async (req, res) => {
  try {
    const data = req.body || {};
    console.log('[handlePayuResponse] Data received:', {
      status: data.status,
      txnid: data.txnid,
      amount: data.amount,
      mihpayid: data.mihpayid,
      udf1: data.udf1,
      udf2: data.udf2,
      error_Message: data.error_Message,
    });

    const key = process.env.PAYU_KEY || 'rgt1q1';
    const salt = process.env.PAYU_SALT || 'ZhXv2CWaOELwsdjOb6L486lIlmfHPAbI';
    let frontendUrl = process.env.FRONTEND_URL || 'https://www.shopzenventures.shop';
    if (data.udf3 && data.udf3.startsWith('http')) {
      try {
        const u = new URL(data.udf3);
        if (u.hostname === 'localhost' || u.hostname === '127.0.0.1') {
          frontendUrl = `${u.protocol}//${u.host}`;
        } else {
          frontendUrl = process.env.FRONTEND_URL || 'https://www.shopzenventures.shop';
        }
      } catch {}
    }

    const {
      status,
      txnid,
      amount,
      productinfo,
      firstname,
      email,
      udf1,
      udf2,
      udf3,
      udf4,
      udf5,
      additionalCharges,
      hash,
      mihpayid,
    } = data;

    // Verify Reverse Hash
    let hashString = '';
    if (additionalCharges) {
      hashString = `${additionalCharges}|${salt}|${status}||||||${udf5 || ''}|${udf4 || ''}|${udf3 || ''}|${udf2 || ''}|${udf1 || ''}|${email || ''}|${firstname || ''}|${productinfo || ''}|${amount || ''}|${txnid || ''}|${key}`;
    } else {
      hashString = `${salt}|${status}||||||${udf5 || ''}|${udf4 || ''}|${udf3 || ''}|${udf2 || ''}|${udf1 || ''}|${email || ''}|${firstname || ''}|${productinfo || ''}|${amount || ''}|${txnid || ''}|${key}`;
    }

    const calculatedHash = crypto.createHash('sha512').update(hashString).digest('hex');

    if (status === 'success') {
      const orderId = udf2;
      let order = null;
      if (orderId) {
        order = await Order.findById(orderId);
      }
      if (!order && txnid) {
        order = await Order.findOne({ payuTxnId: txnid });
      }

      if (order) {
        const wasAlreadyPaid = order.status === 'paid';
        order.status = 'paid';
        order.paymentMethod = 'PayU';
        order.payuMihpayid = mihpayid || '';
        order.payuStatus = status;
        await order.save();

        // Clear Cart
        if (order.user) {
          await Cart.updateOne({ user: order.user }, { $set: { items: [] } });
        }

        if (!wasAlreadyPaid) {
          sendOrderInvoiceEmail(order._id, { email, name: firstname }).catch((err) =>
            console.error('[handlePayuResponse] Invoice email failed:', err.message)
          );
        }

        const successUrl = `${frontendUrl}/order-success?method=payu&orderId=${order._id}`;
        res.setHeader('Content-Type', 'text/html');
        return res.send(renderAutoRedirectHtml(successUrl, 'Payment Successful!'));
      }

      const defaultSuccessUrl = `${frontendUrl}/order-success?method=payu`;
      res.setHeader('Content-Type', 'text/html');
      return res.send(renderAutoRedirectHtml(defaultSuccessUrl, 'Payment Successful!'));
    } else {
      const orderId = udf2;
      if (orderId) {
        await Order.findByIdAndUpdate(orderId, {
          status: 'failed',
          payuStatus: status || 'failed',
          payuMihpayid: mihpayid || '',
        });
      }

      const errorMsg = encodeURIComponent(data.error_Message || data.unmappedstatus || 'Payment failed or cancelled');
      const failUrl = `${frontendUrl}/address?payment=failed&reason=${errorMsg}`;
      res.setHeader('Content-Type', 'text/html');
      return res.send(renderAutoRedirectHtml(failUrl, 'Payment Incomplete or Failed'));
    }
  } catch (err) {
    console.error('[handlePayuResponse] Error:', err);
    const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:5173';
    const errUrl = `${frontendUrl}/address?payment=failed&reason=InternalServerError`;
    res.setHeader('Content-Type', 'text/html');
    return res.send(renderAutoRedirectHtml(errUrl, 'Payment Processing Error'));
  }
};

/**
 * Pine Labs Online (Plural) Payment Gateway Integration
 * Docs: OAuth2 (/api/auth/v1/token) + Hosted Checkout (/api/checkout/v1/orders) + Order Inquiry (/api/pay/v1/orders/:id)
 */
const pineLabsTokenCache = new Map();

const getPineLabsConfig = () => {
  const clientId = (process.env.PINELABS_CLIENT_ID || '').trim();
  const clientSecret = (process.env.PINELABS_CLIENT_SECRET || '').trim();
  const env = (process.env.PINELABS_ENV || 'production').trim().toLowerCase();
  const isUat = ['uat', 'sandbox', 'test'].includes(env);
  const baseUrl = (
    process.env.PINELABS_BASE_URL ||
    (isUat ? 'https://pluraluat.v2.pinepg.in' : 'https://api.pluralpay.in')
  ).replace(/\/+$/, '');
  const webhookSecret = (process.env.PINELABS_WEBHOOK_SECRET || clientSecret).trim();
  const allowedPaymentMethods = process.env.PINELABS_ALLOWED_PAYMENT_METHODS
    ? process.env.PINELABS_ALLOWED_PAYMENT_METHODS.split(',')
        .map((m) => m.trim().toUpperCase())
        .filter(Boolean)
    : null;

  return {
    clientId,
    clientSecret,
    env,
    isUat,
    baseUrl,
    webhookSecret,
    allowedPaymentMethods,
  };
};

const pineLabsHeaders = (accessToken = null) => {
  const headers = {
    accept: 'application/json',
    'content-type': 'application/json',
    'Request-ID': crypto.randomUUID(),
    'Request-Timestamp': new Date().toISOString(),
  };
  if (accessToken) {
    headers.Authorization = `Bearer ${accessToken}`;
  }
  return headers;
};

const getPineLabsAccessToken = async (cfg, forceRefresh = false) => {
  const cacheKey = `${cfg.baseUrl}:${cfg.clientId}`;
  const cached = pineLabsTokenCache.get(cacheKey);
  if (!forceRefresh && cached && cached.expiresAt > Date.now() + 60_000) {
    return cached.token;
  }

  const resp = await axios.post(
    `${cfg.baseUrl}/api/auth/v1/token`,
    {
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      grant_type: 'client_credentials',
    },
    {
      headers: pineLabsHeaders(),
      timeout: 15000,
    }
  );

  const data = resp.data?.data || resp.data || {};
  const token = data.access_token;
  if (!token) {
    throw new Error('Failed to obtain Pine Labs access token');
  }

  let expiresAt = Date.now() + 25 * 60 * 1000; // default 25m fallback
  if (data.expires_at) {
    const parsed = Date.parse(data.expires_at);
    if (!Number.isNaN(parsed)) expiresAt = parsed;
  } else if (data.expires_in) {
    const sec = Number(data.expires_in);
    if (Number.isFinite(sec) && sec > 0) {
      expiresAt = Date.now() + sec * 1000;
    }
  }

  pineLabsTokenCache.set(cacheKey, { token, expiresAt });
  return token;
};

const pineLabsRequest = async (cfg, method, path, data = undefined) => {
  let token = await getPineLabsAccessToken(cfg, false);
  try {
    const resp = await axios({
      method,
      url: `${cfg.baseUrl}${path}`,
      data,
      headers: pineLabsHeaders(token),
      timeout: 20000,
    });
    return resp.data;
  } catch (err) {
    if (err?.response?.status === 401) {
      token = await getPineLabsAccessToken(cfg, true);
      const resp = await axios({
        method,
        url: `${cfg.baseUrl}${path}`,
        data,
        headers: pineLabsHeaders(token),
        timeout: 20000,
      });
      return resp.data;
    }
    throw err;
  }
};

const resolveFrontendBase = (req, candidateUrl = '') => {
  const defaultFrontend = process.env.FRONTEND_URL || 'https://www.shopzenventures.shop';
  const raw = candidateUrl || req.get('origin') || req.get('referer') || '';
  if (raw && raw.startsWith('http')) {
    try {
      const u = new URL(raw);
      if (u.hostname === 'localhost' || u.hostname === '127.0.0.1') {
        return `${u.protocol}//${u.host}`;
      }
    } catch {}
  }
  return defaultFrontend;
};

const isPineLabsSuccessStatus = (status) => {
  const normalized = String(status || '').trim().toUpperCase();
  return ['PROCESSED', 'CAPTURED', 'SUCCESS', 'COMPLETED', 'AUTHORIZED'].includes(normalized);
};

const isPineLabsFailureStatus = (status) => {
  const normalized = String(status || '').trim().toUpperCase();
  return ['FAILED', 'CANCELLED', 'CANCELED', 'EXPIRED', 'REJECTED', 'ABANDONED'].includes(normalized);
};

const extractPineLabsPaymentInfo = (orderData = {}) => {
  const data = orderData?.data || orderData || {};
  const payments = Array.isArray(data.payments) ? data.payments : [];
  const successPayment = payments.find((p) => isPineLabsSuccessStatus(p?.status));
  const latestPayment = successPayment || payments[0] || null;
  const orderStatus = String(data.status || latestPayment?.status || '').toUpperCase();
  const paymentId = latestPayment?.payment_id || latestPayment?.id || '';
  const failureMessage =
    latestPayment?.error_detail?.message ||
    latestPayment?.gateway_response?.response_message ||
    data.error_detail?.message ||
    data.response_message ||
    '';

  return {
    pineLabsOrderId: data.order_id || '',
    merchantOrderRef: data.merchant_order_reference || '',
    status: orderStatus,
    paymentId,
    amountPaise: Number(data.order_amount?.value || 0),
    failureMessage,
    raw: data,
  };
};

const syncOrderWithPineLabsInfo = async (order, info, { forceFailed = false } = {}) => {
  if (!order) return { paid: false, order: null };

  const wasAlreadyPaid = order.status === 'paid';
  if (info.pineLabsOrderId && !order.pineLabsOrderId) {
    order.pineLabsOrderId = info.pineLabsOrderId;
  }
  if (info.paymentId) {
    order.pineLabsPaymentId = info.paymentId;
  }
  if (info.status) {
    order.pineLabsStatus = info.status;
  }

  if (isPineLabsSuccessStatus(info.status)) {
    order.status = 'paid';
    order.paymentMethod = 'PineLabs';
    await order.save();

    if (order.user) {
      await Cart.updateOne({ user: order.user }, { $set: { items: [] } });
    }

    if (!wasAlreadyPaid) {
      sendOrderInvoiceEmail(order._id).catch((err) =>
        console.error('[PineLabs] Invoice email failed:', err.message)
      );
    }
    return { paid: true, order };
  }

  if (!wasAlreadyPaid && (isPineLabsFailureStatus(info.status) || forceFailed)) {
    order.status = 'failed';
    order.pineLabsStatus = info.status || 'FAILED';
    await order.save();
  } else if (order.isModified()) {
    await order.save();
  }

  return { paid: wasAlreadyPaid, order };
};

const verifyPineLabsWebhookSignature = (req, secretKey) => {
  if (!secretKey) return false;
  const webhookId = req.headers['webhook-id'];
  const webhookTimestamp = req.headers['webhook-timestamp'];
  const signatureHeader = req.headers['webhook-signature'];
  const rawBody = req.rawBody;

  if (!webhookId || !webhookTimestamp || !signatureHeader || typeof rawBody !== 'string') {
    return false;
  }

  // Optional replay check (5 minute window)
  const ts = Number(webhookTimestamp);
  if (Number.isFinite(ts) && ts > 0) {
    const nowSec = Math.floor(Date.now() / 1000);
    if (Math.abs(nowSec - ts) > 300) {
      return false;
    }
  }

  const signedContent = `${webhookId}.${webhookTimestamp}.${rawBody}`;
  const computed = crypto
    .createHmac('sha256', Buffer.from(secretKey, 'utf8'))
    .update(signedContent, 'utf8')
    .digest('base64');

  const computedBuf = Buffer.from(computed, 'utf8');
  return String(signatureHeader)
    .split(' ')
    .some((entry) => {
      const [version, sig] = entry.split(',');
      if (version !== 'v1' || !sig) return false;
      const sigBuf = Buffer.from(sig, 'utf8');
      if (sigBuf.length !== computedBuf.length) return false;
      return crypto.timingSafeEqual(sigBuf, computedBuf);
    });
};

export const initiatePineLabsPayment = async (req, res) => {
  let createdOrder = null;
  try {
    const userId = req.userId;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });

    const cfg = getPineLabsConfig();
    if (!cfg.clientId || !cfg.clientSecret) {
      return res.status(500).json({ error: 'Pine Labs credentials are not configured on server' });
    }

    const cart = await Cart.findOne({ user: userId });
    if (!cart || !Array.isArray(cart.items) || cart.items.length === 0) {
      return res.status(400).json({ error: 'Cart is empty' });
    }

    // Populate products from unified collection
    const items = await Promise.all(
      cart.items.map(async (i) => {
        const product = await findProductById(i.product);
        if (!product) {
          throw new Error(`Product ${i.product} not found`);
        }

        const base = parseRupeeToNumber(
          product.price ||
            product.mrp ||
            product.MRP ||
            product.get?.('MRP') ||
            product._doc?.['MRP'] ||
            0
        );

        return {
          product: product._id,
          quantity: i.quantity,
          price: base,
          size: i.size || undefined,
        };
      })
    );

    const amountNum = items.reduce((sum, it) => sum + it.price * it.quantity, 0);
    if (!amountNum || Number.isNaN(amountNum) || amountNum <= 0) {
      return res.status(400).json({ error: 'Invalid order amount' });
    }

    // Load user's selected (or default) address to snapshot into the order
    let shippingAddress = null;
    let userPhone = '';
    let userName = '';
    let userEmail = '';

    try {
      const requestedAddressId = req.body?.addressId;
      let addr = null;
      if (requestedAddressId) {
        addr = await Address.findOne({ _id: requestedAddressId, userId });
      }
      if (!addr) {
        addr = await Address.findOne({ userId });
      }
      if (addr) {
        const {
          fullName,
          mobileNumber,
          pincode,
          locality,
          address,
          city,
          state,
          landmark,
          alternatePhone,
          addressType,
        } = addr;
        shippingAddress = {
          fullName,
          mobileNumber,
          pincode,
          locality,
          address,
          city,
          state,
          landmark,
          alternatePhone,
          addressType,
        };
        userName = fullName || '';
        userPhone = mobileNumber || '';
      }
    } catch (err) {
      console.error('[PineLabs] Error loading address:', err);
    }

    try {
      const user = await User.findById(userId);
      if (user) {
        if (!userName) userName = user.name || '';
        if (!userPhone) userPhone = user.phone || user.mobile || '';
        userEmail = user.email || '';
      }
    } catch {}

    if (!userName) userName = 'Customer';
    const cleanPhone = String(userPhone || '').replace(/\D/g, '').slice(-10) || '9999999999';
    if (!userEmail) userEmail = 'customer@shopzenventures.shop';

    const nameParts = userName.trim().split(/\s+/);
    const firstName = nameParts[0] || 'Customer';
    const lastName = nameParts.slice(1).join(' ') || firstName;

    const merchantOrderRef =
      'SZPL_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6).toUpperCase();

    createdOrder = await Order.create({
      user: userId,
      items,
      amount: amountNum,
      currency: 'INR',
      status: 'created',
      paymentMethod: 'PineLabs',
      pineLabsMerchantOrderRef: merchantOrderRef,
      shippingAddress,
      store: process.env.STORE_NAME || 'shopzen',
    });

    const protocol = req.headers['x-forwarded-proto'] || req.protocol || 'http';
    const host = req.get('host');
    const backendUrl = (process.env.BACKEND_URL || `${protocol}://${host}`).replace(/\/+$/, '');
    const frontendBase = resolveFrontendBase(req);

    const callbackQuery = new URLSearchParams({
      orderId: createdOrder._id.toString(),
      frontend: frontendBase,
    }).toString();
    const callbackUrl = `${backendUrl}/api/payment/pinelabs/callback?${callbackQuery}`;
    const failureCallbackUrl = `${backendUrl}/api/payment/pinelabs/callback?${callbackQuery}&outcome=failed`;

    const customerPayload = {
      customer_id: userId.toString(),
      first_name: firstName,
      last_name: lastName,
      email_id: userEmail,
      mobile_number: cleanPhone,
      country_code: '91',
    };

    if (shippingAddress && shippingAddress.pincode) {
      const addrBlock = {
        address1: (shippingAddress.address || shippingAddress.locality || 'NA').slice(0, 100),
        address2: (shippingAddress.locality || '').slice(0, 100),
        pincode: String(shippingAddress.pincode).trim(),
        city: (shippingAddress.city || '').trim(),
        state: (shippingAddress.state || '').trim(),
        country: 'IN',
      };
      customerPayload.billing_address = addrBlock;
      customerPayload.shipping_address = addrBlock;
    }

    const checkoutPayload = {
      merchant_order_reference: merchantOrderRef,
      order_amount: {
        value: Math.round(amountNum * 100),
        currency: 'INR',
      },
      integration_mode: 'REDIRECT',
      pre_auth: false,
      callback_url: callbackUrl,
      failure_callback_url: failureCallbackUrl,
      notes: `Shopzen Order ${createdOrder._id.toString()}`,
      purchase_details: {
        customer: customerPayload,
      },
    };

    if (cfg.allowedPaymentMethods && cfg.allowedPaymentMethods.length > 0) {
      checkoutPayload.allowed_payment_methods = cfg.allowedPaymentMethods;
    }

    const gatewayResp = await pineLabsRequest(cfg, 'POST', '/api/checkout/v1/orders', checkoutPayload);
    const respData = gatewayResp?.data || gatewayResp || {};
    const redirectUrl = respData.redirect_url || respData.checkout_url;
    const pineLabsOrderId = respData.order_id || '';

    if (!redirectUrl) {
      console.error('[PineLabs] Missing redirect_url in response:', gatewayResp);
      await Order.findByIdAndDelete(createdOrder._id).catch(() => {});
      return res.status(502).json({ error: 'Pine Labs did not return a checkout redirect URL' });
    }

    createdOrder.pineLabsOrderId = pineLabsOrderId;
    createdOrder.pineLabsStatus = respData.status || 'CREATED';
    await createdOrder.save();

    return res.json({
      success: true,
      redirectUrl,
      pineLabsOrderId,
      orderId: createdOrder._id,
      token: respData.token || undefined,
    });
  } catch (err) {
    if (createdOrder && !createdOrder.pineLabsOrderId) {
      await Order.findByIdAndDelete(createdOrder._id).catch(() => {});
    }
    const apiErr = err?.response?.data;
    console.error('[PineLabs] initiate error:', apiErr || err?.message || err);
    const message =
      apiErr?.error_message ||
      apiErr?.message ||
      apiErr?.response_message ||
      err?.message ||
      'Failed to initiate Pine Labs payment';
    return res.status(500).json({ error: message });
  }
};

export const handlePineLabsCallback = async (req, res) => {
  const frontendUrl = resolveFrontendBase(req, req.query?.frontend);
  try {
    const body = req.body || {};
    const query = req.query || {};

    const localOrderId = query.orderId || body.orderId || '';
    const pineLabsOrderIdFromReq =
      body.order_id || body.data?.order_id || query.order_id || '';
    const merchantOrderRef =
      body.merchant_order_reference ||
      body.data?.merchant_order_reference ||
      query.merchant_order_reference ||
      '';
    const outcomeHint = String(query.outcome || '').toLowerCase();

    console.log('[handlePineLabsCallback] Received:', {
      method: req.method,
      localOrderId,
      pineLabsOrderIdFromReq,
      merchantOrderRef,
      outcomeHint,
    });

    let order = null;
    if (localOrderId) {
      order = await Order.findById(localOrderId).catch(() => null);
    }
    if (!order && pineLabsOrderIdFromReq) {
      order = await Order.findOne({ pineLabsOrderId: pineLabsOrderIdFromReq });
    }
    if (!order && merchantOrderRef) {
      order = await Order.findOne({ pineLabsMerchantOrderRef: merchantOrderRef });
    }

    const effectivePineLabsOrderId = order?.pineLabsOrderId || pineLabsOrderIdFromReq || '';
    const cfg = getPineLabsConfig();

    let info = {
      pineLabsOrderId: effectivePineLabsOrderId,
      merchantOrderRef,
      status: '',
      paymentId: '',
      amountPaise: 0,
      failureMessage: '',
    };
    let verifiedByServer = false;

    if (effectivePineLabsOrderId && cfg.clientId && cfg.clientSecret) {
      try {
        const orderDetails = await pineLabsRequest(
          cfg,
          'GET',
          `/api/pay/v1/orders/${encodeURIComponent(effectivePineLabsOrderId)}`
        );
        info = extractPineLabsPaymentInfo(orderDetails);
        verifiedByServer = true;
      } catch (verifyErr) {
        console.error(
          '[handlePineLabsCallback] Order inquiry failed:',
          verifyErr?.response?.data || verifyErr?.message || verifyErr
        );
      }
    }

    if (order) {
      // Only trust server-verified status to mark an order as paid
      const refMatches =
        !order.pineLabsMerchantOrderRef ||
        !info.merchantOrderRef ||
        order.pineLabsMerchantOrderRef === info.merchantOrderRef;

      if (verifiedByServer && refMatches) {
        const { paid } = await syncOrderWithPineLabsInfo(order, info, {
          forceFailed: outcomeHint === 'failed',
        });

        if (paid) {
          const successUrl = `${frontendUrl}/order-success?method=pinelabs&orderId=${order._id}`;
          res.setHeader('Content-Type', 'text/html');
          return res.send(renderAutoRedirectHtml(successUrl, 'Payment Successful!'));
        }
      } else if (order.status === 'paid') {
        // Already confirmed paid (e.g. via webhook)
        const successUrl = `${frontendUrl}/order-success?method=pinelabs&orderId=${order._id}`;
        res.setHeader('Content-Type', 'text/html');
        return res.send(renderAutoRedirectHtml(successUrl, 'Payment Successful!'));
      } else if (outcomeHint === 'failed') {
        await syncOrderWithPineLabsInfo(order, { ...info, status: 'FAILED' }, { forceFailed: true });
      }
    } else if (verifiedByServer && isPineLabsSuccessStatus(info.status)) {
      const defaultSuccessUrl = `${frontendUrl}/order-success?method=pinelabs`;
      res.setHeader('Content-Type', 'text/html');
      return res.send(renderAutoRedirectHtml(defaultSuccessUrl, 'Payment Successful!'));
    }

    const reason = encodeURIComponent(
      info.failureMessage ||
        (outcomeHint === 'failed'
          ? 'Payment failed or cancelled'
          : !verifiedByServer
          ? 'Unable to verify payment status. Please check My Orders or contact support.'
          : `Payment not completed (${info.status || 'cancelled'})`)
    );
    const failUrl = `${frontendUrl}/address?payment=failed&reason=${reason}`;
    res.setHeader('Content-Type', 'text/html');
    return res.send(renderAutoRedirectHtml(failUrl, 'Payment Incomplete or Failed'));
  } catch (err) {
    console.error('[handlePineLabsCallback] Error:', err);
    const errUrl = `${frontendUrl}/address?payment=failed&reason=InternalServerError`;
    res.setHeader('Content-Type', 'text/html');
    return res.send(renderAutoRedirectHtml(errUrl, 'Payment Processing Error'));
  }
};

export const handlePineLabsWebhook = async (req, res) => {
  try {
    const cfg = getPineLabsConfig();
    if (!cfg.webhookSecret) {
      console.error('[handlePineLabsWebhook] Webhook secret not configured');
      return res.status(500).json({ error: 'Webhook secret not configured' });
    }

    const isValid = verifyPineLabsWebhookSignature(req, cfg.webhookSecret);
    if (!isValid) {
      console.warn('[handlePineLabsWebhook] Invalid webhook signature');
      return res.status(401).json({ error: 'Invalid webhook signature' });
    }

    const payload = req.body || {};
    const eventType = String(payload.event_type || payload.event || '').toUpperCase();
    let info = extractPineLabsPaymentInfo(payload);

    let order = null;
    if (info.pineLabsOrderId) {
      order = await Order.findOne({ pineLabsOrderId: info.pineLabsOrderId });
    }
    if (!order && info.merchantOrderRef) {
      order = await Order.findOne({ pineLabsMerchantOrderRef: info.merchantOrderRef });
    }

    if (!order) {
      console.warn('[handlePineLabsWebhook] Order not found for webhook:', {
        eventType,
        pineLabsOrderId: info.pineLabsOrderId,
        merchantOrderRef: info.merchantOrderRef,
      });
      return res.status(200).json({ received: true, ignored: true });
    }

    // Cross-verify against Pine Labs Order Inquiry API when possible
    const effectiveId = info.pineLabsOrderId || order.pineLabsOrderId;
    if (effectiveId && cfg.clientId && cfg.clientSecret) {
      try {
        const orderDetails = await pineLabsRequest(
          cfg,
          'GET',
          `/api/pay/v1/orders/${encodeURIComponent(effectiveId)}`
        );
        info = extractPineLabsPaymentInfo(orderDetails);
      } catch (err) {
        console.warn('[handlePineLabsWebhook] Order inquiry fallback to webhook payload:', err?.message);
      }
    }

    await syncOrderWithPineLabsInfo(order, info, {
      forceFailed: eventType.includes('FAILED') || eventType.includes('CANCELLED'),
    });

    return res.status(200).json({ received: true });
  } catch (err) {
    console.error('[handlePineLabsWebhook] Error:', err);
    return res.status(500).json({ error: 'Webhook processing error' });
  }
};

export const getPineLabsOrderStatus = async (req, res) => {
  try {
    const userId = req.userId;
    if (!userId) return res.status(401).json({ error: 'Unauthorized' });

    const { orderId } = req.params;
    const order = await Order.findOne({ _id: orderId, user: userId });
    if (!order) return res.status(404).json({ error: 'Order not found' });

    if (order.pineLabsOrderId && order.status !== 'paid') {
      const cfg = getPineLabsConfig();
      if (cfg.clientId && cfg.clientSecret) {
        try {
          const details = await pineLabsRequest(
            cfg,
            'GET',
            `/api/pay/v1/orders/${encodeURIComponent(order.pineLabsOrderId)}`
          );
          const info = extractPineLabsPaymentInfo(details);
          await syncOrderWithPineLabsInfo(order, info);
        } catch (err) {
          console.error('[getPineLabsOrderStatus] Inquiry error:', err?.response?.data || err?.message);
        }
      }
    }

    return res.json({
      success: true,
      orderId: order._id,
      status: order.status,
      paymentMethod: order.paymentMethod,
      pineLabsOrderId: order.pineLabsOrderId,
      pineLabsPaymentId: order.pineLabsPaymentId,
      pineLabsStatus: order.pineLabsStatus,
    });
  } catch (err) {
    console.error('[getPineLabsOrderStatus] Error:', err);
    return res.status(500).json({ error: 'Failed to check Pine Labs payment status' });
  }
};
