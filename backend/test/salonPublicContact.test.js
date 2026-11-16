const test = require('node:test');
const assert = require('node:assert/strict');
const Salon = require('../models/salon');
const Booking = require('../models/booking');
const Rating = require('../models/rating');
const User = require('../models/user');
const { getSalons, getSalonById } = require('../controllers/salonController');

const createResponse = () => ({
  statusCode: 200,
  status(code) {
    this.statusCode = code;
    return this;
  },
  json(body) {
    this.body = body;
    return this;
  },
});

test('public salon discovery and detail responses include the business call number', async () => {
  const originals = {
    salonFind: Salon.find,
    salonFindOne: Salon.findOne,
    bookingAggregate: Booking.aggregate,
    bookingFind: Booking.find,
    ratingAggregate: Rating.aggregate,
    userFind: User.find,
    userExists: User.exists,
  };
  const salonId = '0123456789abcdef01234567';
  const salon = {
    _id: salonId,
    ownerId: null,
    name: 'Studio One',
    city: 'Sample City',
    address: '1 Main Street',
    phone: '+14155550123',
    lat: 10,
    lng: 20,
    isOpen: true,
    isApproved: true,
    isActive: true,
    services: [{ name: 'Trim', category: 'Haircut', price: 20, durationMinutes: 30 }],
  };
  User.find = () => ({ distinct: async () => [] });
  User.exists = async () => false;
  Salon.find = () => ({
    sort() { return this; },
    limit() { return this; },
    lean: async () => [salon],
  });
  Salon.findOne = async () => ({ ownerId: null, toObject: () => ({ ...salon }) });
  Booking.aggregate = async () => [];
  Booking.find = () => ({
    select() { return this; },
    sort() { return this; },
    lean: async () => [],
  });
  Rating.aggregate = async () => [];

  try {
    const listResponse = createResponse();
    await getSalons({ query: {} }, listResponse, (error) => { throw error; });
    assert.equal(listResponse.body.salons[0].phone, salon.phone);

    const detailResponse = createResponse();
    await getSalonById({ params: { id: salonId } }, detailResponse, (error) => { throw error; });
    assert.equal(detailResponse.body.salon.phone, salon.phone);
  } finally {
    Salon.find = originals.salonFind;
    Salon.findOne = originals.salonFindOne;
    Booking.aggregate = originals.bookingAggregate;
    Booking.find = originals.bookingFind;
    Rating.aggregate = originals.ratingAggregate;
    User.find = originals.userFind;
    User.exists = originals.userExists;
  }
});
