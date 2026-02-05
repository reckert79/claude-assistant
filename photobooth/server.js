import express from 'express';
import multer from 'multer';
import sharp from 'sharp';
import { v4 as uuidv4 } from 'uuid';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { removeBackground } from '@imgly/background-removal-node';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = 3000;

// CORS - allow access from any device on the network
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') {
    return res.sendStatus(200);
  }
  next();
});

// Middleware
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));
app.use(express.static(path.join(__dirname, 'public')));
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));
app.use('/backgrounds', express.static(path.join(__dirname, 'backgrounds')));
app.use('/test-portraits', express.static(path.join(__dirname, '..', 'test-portraits')));

// Ensure directories exist
['uploads', 'uploads/originals', 'uploads/cropped', 'uploads/composites', 'backgrounds'].forEach(dir => {
  const fullPath = path.join(__dirname, dir);
  if (!fs.existsSync(fullPath)) fs.mkdirSync(fullPath, { recursive: true });
});

// Upload config
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, path.join(__dirname, 'uploads/originals')),
  filename: (req, file, cb) => cb(null, `${uuidv4()}-${file.originalname}`)
});
const upload = multer({ storage, limits: { fileSize: 20 * 1024 * 1024 } });

// ===== IN-MEMORY DATA STORE =====
const events = {};       // eventId -> { name, date, vips: [], backgrounds: [] }
const participants = {};  // eventId -> { participantId -> { name, croppedPhoto, isVip, timestamp } }

// ===== API ROUTES =====

// Create an event
app.post('/api/events', (req, res) => {
  const { name, date } = req.body;
  const eventId = uuidv4().slice(0, 8);
  events[eventId] = {
    id: eventId,
    name: name || 'Test Event',
    date: date || new Date().toISOString().split('T')[0],
    vips: [],
    backgrounds: ['white']
  };
  participants[eventId] = {};
  console.log(`[EVENT] Created: ${events[eventId].name} (${eventId})`);
  res.json({ success: true, event: events[eventId] });
});

// Get event info
app.get('/api/events/:eventId', (req, res) => {
  const event = events[req.params.eventId];
  if (!event) return res.status(404).json({ error: 'Event not found' });
  res.json({ event, participantCount: Object.keys(participants[req.params.eventId] || {}).length });
});

// List all events
app.get('/api/events', (req, res) => {
  res.json({ events: Object.values(events) });
});

// Upload a photo and auto-crop face(s)
app.post('/api/events/:eventId/capture', upload.single('photo'), async (req, res) => {
  try {
    const { eventId } = req.params;
    if (!events[eventId]) return res.status(404).json({ error: 'Event not found' });

    const filePath = req.file.path;
    const image = sharp(filePath);
    const metadata = await image.metadata();

    // For now, we do a smart center crop - face detection will enhance this
    // Crop from roughly 20% from top to 70% height (stomach and up)
    const cropTop = Math.floor(metadata.height * 0.05);
    const cropHeight = Math.floor(metadata.height * 0.75);
    const cropWidth = metadata.width;

    const croppedId = uuidv4().slice(0, 8);
    const croppedPath = path.join(__dirname, 'uploads/cropped', `${croppedId}.png`);

    // First crop the image
    const croppedBuffer = await image
      .extract({ left: 0, top: cropTop, width: cropWidth, height: cropHeight })
      .resize(600, 800, { fit: 'cover', position: 'top' })
      .png()
      .toBuffer();

    // Remove background to create transparent cutout
    const transparentBuffer = await removeBackgroundFromImage(croppedBuffer);

    // Save the transparent PNG
    await sharp(transparentBuffer).png().toFile(croppedPath);

    console.log(`[CAPTURE] Photo cropped + background removed: ${croppedId}`);

    res.json({
      success: true,
      croppedId,
      croppedUrl: `/uploads/cropped/${croppedId}.png`,
      originalUrl: `/uploads/originals/${path.basename(filePath)}`
    });
  } catch (err) {
    console.error('[CAPTURE ERROR]', err);
    res.status(500).json({ error: err.message });
  }
});

// Capture from webcam (base64 data)
app.post('/api/events/:eventId/capture-webcam', async (req, res) => {
  try {
    const { eventId } = req.params;
    if (!events[eventId]) return res.status(404).json({ error: 'Event not found' });

    const { imageData } = req.body;
    if (!imageData) return res.status(400).json({ error: 'No image data' });

    // Decode base64
    const base64Data = imageData.replace(/^data:image\/\w+;base64,/, '');
    const buffer = Buffer.from(base64Data, 'base64');

    const image = sharp(buffer);
    const metadata = await image.metadata();

    // Smart crop: top portion (stomach and up)
    const cropTop = Math.floor(metadata.height * 0.05);
    const cropHeight = Math.floor(metadata.height * 0.75);

    const croppedId = uuidv4().slice(0, 8);
    const croppedPath = path.join(__dirname, 'uploads/cropped', `${croppedId}.png`);

    // Save original
    const origPath = path.join(__dirname, 'uploads/originals', `${croppedId}-original.png`);
    await sharp(buffer).toFile(origPath);

    // First crop the image
    const croppedBuffer = await image
      .extract({ left: 0, top: cropTop, width: metadata.width, height: cropHeight })
      .resize(600, 800, { fit: 'cover', position: 'top' })
      .png()
      .toBuffer();

    // Remove background to create transparent cutout
    const transparentBuffer = await removeBackgroundFromImage(croppedBuffer);

    // Save the transparent PNG
    await sharp(transparentBuffer).png().toFile(croppedPath);

    console.log(`[WEBCAM CAPTURE] Photo cropped + background removed: ${croppedId}`);

    res.json({
      success: true,
      croppedId,
      croppedUrl: `/uploads/cropped/${croppedId}.png`
    });
  } catch (err) {
    console.error('[WEBCAM CAPTURE ERROR]', err);
    res.status(500).json({ error: err.message });
  }
});

// Register a participant (name + cropped photo)
app.post('/api/events/:eventId/register', (req, res) => {
  const { eventId } = req.params;
  const { name, croppedId, croppedUrl, isVip } = req.body;

  if (!events[eventId]) return res.status(404).json({ error: 'Event not found' });
  if (!name) return res.status(400).json({ error: 'Name is required' });

  const participantId = uuidv4().slice(0, 8);

  participants[eventId][participantId] = {
    id: participantId,
    name,
    croppedId,
    croppedUrl: croppedUrl || `/uploads/cropped/${croppedId}.png`,
    isVip: isVip || false,
    timestamp: Date.now()
  };

  if (isVip) {
    events[eventId].vips.push(participantId);
  }

  console.log(`[REGISTER] ${name} (${participantId}) ${isVip ? '[VIP]' : ''}`);

  res.json({ success: true, participant: participants[eventId][participantId] });
});

// Get all participants for an event (VIPs first, then alphabetical)
app.get('/api/events/:eventId/participants', (req, res) => {
  const { eventId } = req.params;
  if (!events[eventId]) return res.status(404).json({ error: 'Event not found' });

  const all = Object.values(participants[eventId] || {});

  // Sort: VIPs first (by timestamp), then non-VIPs alphabetically
  const vips = all.filter(p => p.isVip).sort((a, b) => a.timestamp - b.timestamp);
  const regular = all.filter(p => !p.isVip).sort((a, b) => a.name.localeCompare(b.name));

  res.json({ participants: [...vips, ...regular] });
});

// Generate group photo composite
app.post('/api/events/:eventId/composite', async (req, res) => {
  try {
    const { eventId } = req.params;
    const { participantIds, background } = req.body;

    if (!events[eventId]) return res.status(404).json({ error: 'Event not found' });
    if (!participantIds || participantIds.length < 2) {
      return res.status(400).json({ error: 'Need at least 2 people for a group photo' });
    }

    const people = participantIds
      .map(id => participants[eventId][id])
      .filter(Boolean);

    if (people.length < 2) {
      return res.status(400).json({ error: 'Could not find all selected participants' });
    }

    console.log(`[COMPOSITE] Generating group photo: ${people.map(p => p.name).join(', ')}`);

    // ===== COMPOSITE GENERATION =====
    const count = people.length;

    // Canvas dimensions - tighter for group pose look
    const canvasWidth = Math.max(1000, count * 350);
    const canvasHeight = 900;
    const personWidth = 450;
    const personHeight = 700;

    // Calculate positions for natural group pose - people layered together
    const positions = calculateGroupPositions(count, canvasWidth, canvasHeight, personWidth, personHeight);

    // Create base canvas with alpha channel for proper transparency compositing
    let compositeInputs = [];

    // Background
    let baseImage;
    if (background && background !== 'white' && fs.existsSync(path.join(__dirname, 'backgrounds', background))) {
      baseImage = await sharp(path.join(__dirname, 'backgrounds', background))
        .resize(canvasWidth, canvasHeight, { fit: 'cover' })
        .png()
        .toBuffer();
    } else {
      // Soft gradient background
      baseImage = await sharp({
        create: {
          width: canvasWidth,
          height: canvasHeight,
          channels: 4,
          background: { r: 230, g: 235, b: 245, alpha: 1 }
        }
      }).png().toBuffer();
    }

    // ===== HEAD SIZE NORMALIZATION =====
    // Measure each persons head width so we can scale them to match
    console.log('[COMPOSITE] Measuring head sizes for normalization...');
    const headMeasurements = [];

    for (let i = 0; i < people.length; i++) {
      const person = people[i];
      const croppedPath = path.join(__dirname, 'uploads/cropped', `${person.croppedId}.png`);

      if (!fs.existsSync(croppedPath)) {
        console.warn(`[COMPOSITE] Missing photo for ${person.name}`);
        headMeasurements.push({ headWidth: 0, name: person.name });
        continue;
      }

      const measurement = await measureHeadWidth(croppedPath);
      headMeasurements.push({ ...measurement, name: person.name, path: croppedPath });
      console.log(`[COMPOSITE] ${person.name}: head width = ${measurement.headWidth}px`);
    }

    // Calculate target head width - use the average head width as the target for smoother results
    const validHeadWidths = headMeasurements.filter(m => m.headWidth > 0).map(m => m.headWidth);
    validHeadWidths.sort((a, b) => a - b);

    // Use average instead of median for more balanced sizing across all participants
    const targetHeadWidth = validHeadWidths.length > 0
      ? Math.round(validHeadWidths.reduce((a, b) => a + b, 0) / validHeadWidths.length)
      : 150;

    console.log(`[COMPOSITE] Target head width: ${targetHeadWidth}px (avg of ${validHeadWidths.join(', ')})`);

    // Calculate scale factors for each person to normalize head sizes
    // Tighter clamp range ensures heads are very close in size
    const scaleFactors = headMeasurements.map(m => {
      if (m.headWidth <= 0) return 1.0;
      const scale = targetHeadWidth / m.headWidth;
      // Tighter clamp (0.6x to 1.6x) - prevents extreme distortion while keeping heads similar
      return Math.max(0.6, Math.min(1.6, scale));
    });

    scaleFactors.forEach((sf, i) => {
      console.log(`[COMPOSITE] ${headMeasurements[i].name}: scale factor = ${sf.toFixed(3)}`);
    });

    // Process each person - they have transparent backgrounds so they layer naturally
    // Sort by position (edges first, center last) so center people are on top
    const indexedPositions = positions.map((pos, i) => ({ ...pos, idx: i }));
    // People at edges render first (behind), center people render last (in front)
    const centerIndex = (count - 1) / 2;
    indexedPositions.sort((a, b) => {
      const distA = Math.abs(a.idx - centerIndex);
      const distB = Math.abs(b.idx - centerIndex);
      return distB - distA; // Furthest from center first (behind)
    });

    for (const pos of indexedPositions) {
      const person = people[pos.idx];
      const croppedPath = path.join(__dirname, 'uploads/cropped', `${person.croppedId}.png`);

      if (!fs.existsSync(croppedPath)) {
        console.warn(`[COMPOSITE] Missing photo for ${person.name}`);
        continue;
      }

      // Apply head-size normalization scale factor
      const headScale = scaleFactors[pos.idx];
      let scaledWidth = Math.floor(pos.width * headScale);
      let scaledHeight = Math.floor(pos.height * headScale);

      // Ensure scaled dimensions dont exceed canvas
      if (scaledWidth > canvasWidth) {
        const clampRatio = canvasWidth / scaledWidth;
        scaledWidth = canvasWidth;
        scaledHeight = Math.floor(scaledHeight * clampRatio);
      }
      if (scaledHeight > canvasHeight) {
        const clampRatio = canvasHeight / scaledHeight;
        scaledHeight = canvasHeight;
        scaledWidth = Math.floor(scaledWidth * clampRatio);
      }

      // Ensure minimum size of 1px
      scaledWidth = Math.max(1, scaledWidth);
      scaledHeight = Math.max(1, scaledHeight);

      // Adjust x position to keep person centered at their assigned spot
      const xOffset = Math.floor((pos.width - scaledWidth) / 2);
      // Adjust y position so feet align at the bottom
      const yOffset = pos.height - scaledHeight;

      // Resize person with head-normalized dimensions
      const personBuffer = await sharp(croppedPath)
        .resize(scaledWidth, scaledHeight, { fit: 'contain', position: 'bottom', background: { r: 0, g: 0, b: 0, alpha: 0 } })
        .png()
        .toBuffer();

      let finalX = Math.max(0, pos.x + xOffset);
      let finalY = Math.max(0, pos.y + yOffset);
      // Ensure the image fits within the canvas
      if (finalX + scaledWidth > canvasWidth) finalX = canvasWidth - scaledWidth;
      if (finalY + scaledHeight > canvasHeight) finalY = canvasHeight - scaledHeight;
      finalX = Math.max(0, finalX);
      finalY = Math.max(0, finalY);

      compositeInputs.push({
        input: personBuffer,
        left: finalX,
        top: finalY
      });
    }

    // Compose the final image
    const compositeId = uuidv4().slice(0, 8);
    const compositePath = path.join(__dirname, 'uploads/composites', `${compositeId}.jpg`);

    if (compositeInputs.length === 0) {
      return res.status(400).json({ error: 'No valid photos found for selected participants' });
    }

    // Log positions for debugging
    compositeInputs.forEach((ci, idx) => {
      console.log(`[COMPOSITE] Layer ${idx}: left=${ci.left}, top=${ci.top}`);
    });

    await sharp(baseImage)
      .composite(compositeInputs)
      .jpeg({ quality: 92 })
      .toFile(compositePath);

    console.log(`[COMPOSITE] Generated: ${compositeId}`);

    res.json({
      success: true,
      compositeId,
      compositeUrl: `/uploads/composites/${compositeId}.jpg`,
      participants: people.map(p => p.name)
    });

  } catch (err) {
    console.error('[COMPOSITE ERROR]', err.message);
    console.error('[COMPOSITE STACK]', err.stack);
    res.status(500).json({ error: 'Composite generation failed: ' + err.message });
  }
});

// Upload background image
app.post('/api/events/:eventId/backgrounds', upload.single('background'), (req, res) => {
  const { eventId } = req.params;
  if (!events[eventId]) return res.status(404).json({ error: 'Event not found' });

  const bgName = req.file.filename;
  events[eventId].backgrounds.push(bgName);

  // Copy to backgrounds folder
  const destPath = path.join(__dirname, 'backgrounds', bgName);
  fs.copyFileSync(req.file.path, destPath);

  res.json({ success: true, background: bgName });
});

// Load test photos from test-portraits
app.post('/api/events/:eventId/load-test-photos', async (req, res) => {
  try {
    const { eventId } = req.params;
    if (!events[eventId]) return res.status(404).json({ error: 'Event not found' });

    const testDir = path.join(__dirname, '..', 'test-portraits');
    const testFiles = ['portrait-01.jpg', 'portrait-02.jpg',
                       'portrait-03.jpg', 'portrait-04.jpg', 'portrait-05.jpg', 'portrait-06.jpg'];

    const testNames = ['James', 'Sarah', 'Michael', 'Emma', 'David', 'Olivia'];
    const vipFlags = [true, true, false, false, false, false]; // First two are VIPs (like bride & groom)

    const registered = [];

    for (let i = 0; i < testFiles.length; i++) {
      const srcPath = path.join(testDir, testFiles[i]);
      if (!fs.existsSync(srcPath)) {
        console.warn(`[TEST] Missing: ${testFiles[i]}`);
        continue;
      }

      // Crop the photo
      const image = sharp(srcPath);
      const metadata = await image.metadata();

      const cropTop = Math.floor(metadata.height * 0.05);
      const cropHeight = Math.floor(metadata.height * 0.75);

      const croppedId = uuidv4().slice(0, 8);
      const croppedPath = path.join(__dirname, 'uploads/cropped', `${croppedId}.png`);

      // Crop the image
      const croppedBuffer = await image
        .extract({ left: 0, top: cropTop, width: metadata.width, height: Math.min(cropHeight, metadata.height - cropTop) })
        .resize(600, 800, { fit: 'cover', position: 'top' })
        .png()
        .toBuffer();

      // Remove background for transparent cutout
      const transparentBuffer = await removeBackgroundFromImage(croppedBuffer);
      await sharp(transparentBuffer).png().toFile(croppedPath);

      // Register
      const participantId = uuidv4().slice(0, 8);
      participants[eventId][participantId] = {
        id: participantId,
        name: testNames[i],
        croppedId,
        croppedUrl: `/uploads/cropped/${croppedId}.png`,
        isVip: vipFlags[i],
        timestamp: Date.now() + i
      };

      if (vipFlags[i]) {
        events[eventId].vips.push(participantId);
      }

      registered.push({ name: testNames[i], isVip: vipFlags[i] });
      console.log(`[TEST] Loaded: ${testNames[i]} ${vipFlags[i] ? '[VIP]' : ''}`);
    }

    res.json({ success: true, loaded: registered });
  } catch (err) {
    console.error('[TEST LOAD ERROR]', err);
    res.status(500).json({ error: err.message });
  }
});

// ===== HELPER FUNCTIONS =====

// Remove background from an image buffer and return transparent PNG buffer
async function removeBackgroundFromImage(inputBuffer) {
  try {
    console.log('[BG-REMOVE] Starting background removal...');
    const startTime = Date.now();

    // Convert buffer to blob for the library
    const blob = new Blob([inputBuffer], { type: 'image/png' });
    const resultBlob = await removeBackground(blob, {
      model: 'medium',
      output: { format: 'image/png' }
    });

    // Convert result blob back to buffer
    const arrayBuffer = await resultBlob.arrayBuffer();
    const resultBuffer = Buffer.from(arrayBuffer);

    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
    console.log(`[BG-REMOVE] Done in ${elapsed}s`);

    return resultBuffer;
  } catch (err) {
    console.error('[BG-REMOVE ERROR]', err.message);
    // Fall back to original image if background removal fails
    return inputBuffer;
  }
}

// Measure head width from a transparent PNG cutout
// Uses neck detection to isolate the head from shoulders/body
async function measureHeadWidth(imagePath) {
  try {
    const image = sharp(imagePath);
    const metadata = await image.metadata();

    // Extract raw pixel data (RGBA)
    const { data, info } = await image
      .raw()
      .ensureAlpha()
      .toBuffer({ resolveWithObject: true });

    const width = info.width;
    const height = info.height;
    const channels = info.channels;

    // Build a width profile - measure the visible width at each row
    const rowWidths = [];
    let topRow = -1;
    let bottomRow = 0;

    for (let y = 0; y < height; y++) {
      let leftmost = width;
      let rightmost = 0;
      let hasPixels = false;

      for (let x = 0; x < width; x++) {
        const alpha = data[(y * width + x) * channels + 3];
        if (alpha > 128) {
          leftmost = Math.min(leftmost, x);
          rightmost = Math.max(rightmost, x);
          hasPixels = true;
        }
      }

      if (hasPixels) {
        if (topRow < 0) topRow = y;
        bottomRow = y;
        rowWidths.push({ y, width: rightmost - leftmost, left: leftmost, right: rightmost });
      } else {
        rowWidths.push({ y, width: 0, left: 0, right: 0 });
      }
    }

    if (topRow < 0) return { headWidth: 0, headTop: 0, headBottom: 0, imageWidth: width, imageHeight: height };

    const visibleHeight = bottomRow - topRow;

    // Multi-pass strategy to find the head accurately
    // 1. Find peak width in upper region (the widest part of the head/face)
    // 2. Scan down from peak to find the neck (significant width drop then increase = shoulders)
    // 3. Measure head as the widest point between top and neck

    let foundNeck = false;
    let peakWidth = 0;
    let peakRow = topRow;
    let maxHeadWidth = 0;

    // First pass: find peak head width in upper 25% of visible area
    const upperEnd = topRow + Math.floor(visibleHeight * 0.25);
    for (let y = topRow; y <= Math.min(upperEnd, height - 1); y++) {
      const rw = rowWidths[y];
      if (rw && rw.width > peakWidth) {
        peakWidth = rw.width;
        peakRow = y;
      }
    }

    // Second pass: from peak, scan down to find neck
    // Neck = where width drops below 75% of peak head width
    // Then verify shoulders exist (width increases again after neck)
    let actualNeckRow = peakRow;
    const neckSearchEnd = topRow + Math.floor(visibleHeight * 0.40);

    for (let y = peakRow; y <= Math.min(neckSearchEnd, height - 1); y++) {
      const rw = rowWidths[y];
      if (rw && rw.width > 0 && rw.width < peakWidth * 0.75) {
        // Found a narrow point - check if shoulders follow (width increases after)
        let shoulderFound = false;
        for (let sy = y + 1; sy <= Math.min(y + Math.floor(visibleHeight * 0.1), height - 1); sy++) {
          const srw = rowWidths[sy];
          if (srw && srw.width > rw.width * 1.3) {
            shoulderFound = true;
            break;
          }
        }
        if (shoulderFound) {
          actualNeckRow = y;
          foundNeck = true;
          break;
        }
      }
    }

    // Measure head width: widest point from top to neck
    if (foundNeck) {
      maxHeadWidth = 0;
      for (let y = topRow; y <= actualNeckRow; y++) {
        const rw = rowWidths[y];
        if (rw && rw.width > maxHeadWidth) {
          maxHeadWidth = rw.width;
        }
      }
      console.log(`[HEAD-DETECT] Neck found at row ${actualNeckRow} (peak ${peakWidth}px, shoulders confirmed). Head width: ${maxHeadWidth}px`);
    } else {
      // No clear neck - tight headshot. Use the smoothed average of the top 20% widths
      const topRegion = rowWidths.slice(topRow, topRow + Math.floor(visibleHeight * 0.20));
      const validWidths = topRegion.filter(rw => rw && rw.width > 0).map(rw => rw.width);
      if (validWidths.length > 0) {
        // Use the 75th percentile as head width (avoids hair width outliers)
        validWidths.sort((a, b) => a - b);
        maxHeadWidth = validWidths[Math.floor(validWidths.length * 0.75)];
      } else {
        maxHeadWidth = peakWidth;
      }
      console.log(`[HEAD-DETECT] No neck found (tight crop). Using 75th pct width: ${maxHeadWidth}px`);
    }

    console.log(`[HEAD-DETECT] Head width: ${maxHeadWidth}px (image: ${width}x${height}, visible: ${topRow}-${bottomRow})`);

    return { headWidth: maxHeadWidth, headTop: topRow, headBottom: neckRow, imageWidth: width, imageHeight: height };
  } catch (err) {
    console.error('[HEAD-DETECT ERROR]', err.message);
    return { headWidth: 0, headTop: 0, headBottom: 0, imageWidth: 600, imageHeight: 800 };
  }
}

function calculateGroupPositions(count, canvasWidth, canvasHeight, personWidth, personHeight) {
  const positions = [];

  // Natural group photo - people overlap significantly since backgrounds are removed
  // More overlap = looks like they are actually posing together
  const overlapFactor = 0.55; // 45% overlap for tight group
  const totalWidth = count * personWidth * overlapFactor;
  const startX = Math.floor((canvasWidth - totalWidth) / 2);

  const centerIndex = (count - 1) / 2;

  for (let i = 0; i < count; i++) {
    let x = Math.floor(startX + i * personWidth * overlapFactor);

    // Center people are slightly larger and positioned lower (forward)
    const centerOffset = Math.abs(i - centerIndex);

    // Size: center people 5% larger, edges smaller
    const sizeScale = 1.05 - (centerOffset * 0.05);
    const w = Math.floor(personWidth * sizeScale);
    const h = Math.floor(personHeight * sizeScale);

    // Y position: center people lower (in front), edge people higher (behind)
    // This creates depth - like a real group photo
    const yVariation = Math.floor(centerOffset * 25);
    let y = canvasHeight - h - 10 + yVariation;

    // Clamp positions
    x = Math.max(0, Math.min(x, canvasWidth - w));
    y = Math.max(0, Math.min(y, canvasHeight - h));

    positions.push({ x, y, width: w, height: h });
  }

  return positions;
}

// ===== SERVE THE UI =====
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Auto-load wedding event with test photos on startup
async function autoLoadWeddingEvent() {
  try {
    const eventId = 'wedding1';
    events[eventId] = {
      id: eventId,
      name: 'Smith Wedding',
      date: new Date().toISOString().split('T')[0],
      vips: [],
      backgrounds: ['white']
    };
    participants[eventId] = {};

    const testDir = path.join(__dirname, '..', 'test-portraits');
    const testFiles = ['portrait-01.jpg', 'portrait-02.jpg',
                       'portrait-03.jpg', 'portrait-04.jpg', 'portrait-05.jpg', 'portrait-06.jpg'];
    const testNames = ['James', 'Sarah', 'Michael', 'Emma', 'David', 'Olivia'];
    const vipFlags = [true, true, false, false, false, false];

    for (let i = 0; i < testFiles.length; i++) {
      const srcPath = path.join(testDir, testFiles[i]);
      if (!fs.existsSync(srcPath)) {
        console.warn(`[AUTO-LOAD] Missing: ${testFiles[i]}`);
        continue;
      }

      const image = sharp(srcPath);
      const metadata = await image.metadata();

      const cropTop = Math.floor(metadata.height * 0.05);
      const cropHeight = Math.floor(metadata.height * 0.75);

      const croppedId = `person-${i}`;
      const croppedPath = path.join(__dirname, 'uploads/cropped', `${croppedId}.png`);

      // Crop the image first
      const croppedBuffer = await image
        .extract({ left: 0, top: cropTop, width: metadata.width, height: Math.min(cropHeight, metadata.height - cropTop) })
        .resize(600, 800, { fit: 'cover', position: 'top' })
        .png()
        .toBuffer();

      // Remove background for transparent cutout
      const transparentBuffer = await removeBackgroundFromImage(croppedBuffer);
      await sharp(transparentBuffer).png().toFile(croppedPath);

      const participantId = `p${i}`;
      participants[eventId][participantId] = {
        id: participantId,
        name: testNames[i],
        croppedId,
        croppedUrl: `/uploads/cropped/${croppedId}.png`,
        isVip: vipFlags[i],
        timestamp: Date.now() + i
      };

      if (vipFlags[i]) {
        events[eventId].vips.push(participantId);
      }

      console.log(`[AUTO-LOAD] ${testNames[i]} ${vipFlags[i] ? '[VIP]' : ''} - photo ready (bg removed)`);
    }

    console.log(`[AUTO-LOAD] Wedding event ready with ${Object.keys(participants[eventId]).length} people`);
  } catch (err) {
    console.error('[AUTO-LOAD ERROR]', err);
  }
}

// Start server
app.listen(PORT, async () => {
  console.log('');
  console.log('========================================');
  console.log('    ARTIFY BOOTH - Group Photo System');
  console.log('========================================');
  console.log(`    Server running: http://localhost:${PORT}`);
  console.log(`    Time: ${new Date().toLocaleString()}`);
  console.log('========================================');
  console.log('');

  // Auto-load wedding event
  await autoLoadWeddingEvent();
});
