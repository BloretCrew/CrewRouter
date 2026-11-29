'use strict';
const express = require('express');
const router = express.Router();
router.use(require('./sessions-view/listing'));
router.use(require('./sessions-view/search'));
router.use(require('./sessions-view/details'));
router.use(require('./sessions-view/summary'));
module.exports = router;
