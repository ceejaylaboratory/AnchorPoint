import { Router } from 'express';
import { authMiddleware } from '../middleware/auth.middleware';
import { validate } from '../middleware/validate.middleware';
import { idParams } from '../schemas/common.schemas';
import {
  recurringPaymentBodySchema,
  recurringPaymentStatusBodySchema,
} from '../schemas/payments.schemas';
import {
  createRecurringPaymentSchedule,
  deleteRecurringPaymentSchedule,
  listRecurringPaymentSchedules,
  updateRecurringPaymentScheduleStatus,
} from '../controllers/recurring-payments.controller';

const router = Router();

router.get('/', authMiddleware, listRecurringPaymentSchedules);
router.post('/', authMiddleware, validate({ body: recurringPaymentBodySchema }), createRecurringPaymentSchedule);
router.patch('/:id/status', authMiddleware, validate({ params: idParams(), body: recurringPaymentStatusBodySchema }), updateRecurringPaymentScheduleStatus);
router.delete('/:id', authMiddleware, validate({ params: idParams() }), deleteRecurringPaymentSchedule);

export default router;
