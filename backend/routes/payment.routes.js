import { Router } from 'express';
import { 
  createOrder, 
  verifyPayment, 
  createCodOrder, 
  initiatePayuPayment, 
  handlePayuResponse,
  initiatePineLabsPayment,
  handlePineLabsCallback,
  handlePineLabsWebhook,
  getPineLabsOrderStatus
} from '../controllers/payment.controller.js';
import auth from '../middleware/auth.js';

const router = Router();

// Razorpay Routes
router.post('/orders', createOrder);
router.post('/verify', auth, verifyPayment);

// COD Route
router.post('/cod', auth, createCodOrder);

// PayU Routes
router.post('/payu/initiate', auth, initiatePayuPayment);
router.post('/payu/response', handlePayuResponse);

// Pine Labs Online Routes
router.post('/pinelabs/initiate', auth, initiatePineLabsPayment);
router.get('/pinelabs/callback', handlePineLabsCallback);
router.post('/pinelabs/callback', handlePineLabsCallback);
router.post('/pinelabs/webhook', handlePineLabsWebhook);
router.get('/pinelabs/status/:orderId', auth, getPineLabsOrderStatus);

export default router;
