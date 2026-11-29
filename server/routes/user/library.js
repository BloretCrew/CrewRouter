'use strict';
const express = require('express');
const router = express.Router();
router.use(require('./library/models'));
router.use(require('./library/details'));
router.use(require('./library/taxonomy'));
router.use(require('./library/ordering'));
router.use(require('./library/preferences'));
module.exports = router;
