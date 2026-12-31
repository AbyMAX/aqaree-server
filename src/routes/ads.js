const express = require('express');
const pool = require('../db/pool');
const { publicLimiter } = require('../rateLimit');

const router = express.Router();

// GET /api/ads — active sponsored slots within their flight dates.
// Managed via SQL/admin (no public writes); rendering is client-side.
router.get('/', publicLimiter, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, title_ar, title_en, body_ar, body_en, image_url, link_url, sort_order
         FROM ads
        WHERE active = TRUE
          AND (starts_at IS NULL OR starts_at <= now())
          AND (ends_at IS NULL OR ends_at > now())
        ORDER BY sort_order ASC, id ASC
        LIMIT 20`
    );
    return res.json(rows.map((r) => ({
      id: r.id,
      title: r.title_en || '',
      titleAr: r.title_ar || '',
      body: r.body_en || '',
      bodyAr: r.body_ar || '',
      image: r.image_url || '',
      link: r.link_url || '',
    })));
  } catch (err) {
    console.error('ads list:', err.message);
    return res.status(500).json({ message: 'Could not load ads' });
  }
});

module.exports = router;
