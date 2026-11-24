const User = require('../models/user');
const Notification = require('../models/notification');

const notificationExpiry = () => new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);

const notifyAdminsOfPendingSalon = async (salon) => {
  const admins = await User.find({ role: 'admin', isActive: true }).select('_id').lean();
  if (!admins.length) return;

  await Notification.insertMany(admins.map(({ _id }) => ({
    userId: _id,
    type: 'salon_pending_approval',
    title: 'Salon approval requested',
    message: `${salon.name} is awaiting admin review and approval.`,
    details: {
      salonName: salon.name,
      salonAddress: salon.address,
      salonCity: salon.city,
    },
    expiresAt: notificationExpiry(),
  })));
};

const notifyOwnerOfSalonApproval = async (salon) => {
  if (!salon.ownerId) return;

  await Notification.create({
    userId: salon.ownerId,
    type: 'salon_approved',
    title: 'Salon approved',
    message: `${salon.name} has been approved.`,
    details: {
      salonName: salon.name,
      salonAddress: salon.address,
      salonCity: salon.city,
    },
    expiresAt: notificationExpiry(),
  });
};

module.exports = { notifyAdminsOfPendingSalon, notifyOwnerOfSalonApproval };
