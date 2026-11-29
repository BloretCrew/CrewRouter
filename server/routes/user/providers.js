'use strict';
const express = require('express');
const router = express.Router();
router.use(require('./providers/quota'));
router.use(require('./providers/current-model'));
router.use(require('./providers/providers'));
router.use(require('./providers/models'));
module.exports = router;
