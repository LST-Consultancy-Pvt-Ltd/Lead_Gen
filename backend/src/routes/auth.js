const router = require('express').Router();
const { body } = require('express-validator');
const ctrl = require('../controllers/authController');
const { authenticate } = require('../middleware/auth');
const validate = require('../middleware/validate');

router.post('/register',
  [body('name').notEmpty(), body('email').isEmail(), body('password').isLength({ min: 8 }), body('orgName').notEmpty()],
  validate, ctrl.register
);
router.post('/verify-otp',
  [body('email').isEmail(), body('otp').isLength({ min: 4, max: 4 }).isNumeric()],
  validate, ctrl.verifyOtp
);
router.post('/resend-otp',
  [body('email').isEmail()],
  validate, ctrl.resendOtp
);
router.post('/forgot-password',
  [body('email').isEmail()],
  validate, ctrl.forgotPassword
);
router.post('/verify-reset-otp',
  [body('email').isEmail(), body('otp').isLength({ min: 4, max: 4 }).isNumeric()],
  validate, ctrl.verifyResetOtp
);
router.post('/reset-password',
  [body('email').isEmail(), body('resetToken').notEmpty(), body('newPassword').isLength({ min: 8 })],
  validate, ctrl.resetPassword
);
router.post('/login',
  [body('email').isEmail(), body('password').notEmpty()],
  validate, ctrl.login
);
// Google sign-in was removed. It was never configured (GOOGLE_CLIENT_ID unset,
// so every call failed), nothing in the UI called it, and it linked a Google
// account to an existing user by email alone — without checking the token's
// email_verified claim, which is what makes that email trustworthy. Anyone
// bringing it back must verify email_verified before matching on email.
router.post('/refresh', [body('refreshToken').notEmpty()], validate, ctrl.refresh);
router.post('/logout', authenticate, ctrl.logout);
router.get('/me', authenticate, ctrl.me);

module.exports = router;
