const path = require('path');
const crypto = require('crypto');
const multer = require('multer');
const config = require('../config');
const ApiError = require('../utils/ApiError');
const fs = require('fs');
const { uploadsDir, ensureUploadsDir, ensurePrivateUploadsDir } = require('../utils/uploads');
const { detectFileMime } = require('../utils/fileSignature');
const { stripImageFileMetadata } = require('../utils/imageMetadata');

// Extension is derived from the (allowlist-validated) MIME type rather than the
// client-supplied filename, so uploads always land with a correct extension and
// a spoofed filename can never change how the file is served.
const EXT_BY_MIME = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'application/pdf': '.pdf',
};

// Verification documents ("documents" field: IDs, licences) go to the private
// folder, which is never served publicly; images go to the public one.
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    try {
      cb(null, file.fieldname === 'documents' ? ensurePrivateUploadsDir() : ensureUploadsDir());
    } catch (error) {
      cb(error);
    }
  },
  filename: (req, file, cb) => {
    const originalExt = path.extname(file.originalname || '').toLowerCase();
    const safeOriginal = /^\.[a-z0-9]{1,5}$/.test(originalExt) ? originalExt : '';
    const ext = EXT_BY_MIME[file.mimetype] || safeOriginal;
    cb(null, `upload-${Date.now()}-${crypto.randomBytes(6).toString('hex')}${ext}`);
  },
});

// The text fields sent with files (multer allows unlimited fields by default).
const TEXT_LIMITS = { fields: 50, fieldSize: 100 * 1024, parts: 70 };

const reject = (cb, allowed) =>
  cb(
    ApiError.badRequest('Unsupported file type.', {
      file: `allowed: ${allowed.join(', ')}`,
    })
  );

/** Menu item images (images only). */
const imageUpload = multer({
  storage,
  limits: { fileSize: config.vendor.uploads.maxFileSizeBytes, files: 1, ...TEXT_LIMITS },
  fileFilter: (req, file, cb) => {
    if (!config.vendor.uploads.allowedMimeTypes.includes(file.mimetype)) {
      return reject(cb, config.vendor.uploads.allowedMimeTypes);
    }
    cb(null, true);
  },
});

/** Verification documents (images or PDF). */
const documentUpload = multer({
  storage,
  limits: {
    fileSize: config.vendor.uploads.maxDocumentSizeBytes,
    files: config.vendor.uploads.maxDocuments,
    ...TEXT_LIMITS,
  },
  fileFilter: (req, file, cb) => {
    if (!config.vendor.uploads.documentMimeTypes.includes(file.mimetype)) {
      return reject(cb, config.vendor.uploads.documentMimeTypes);
    }
    cb(null, true);
  },
});

/**
 * Vendor registration: one banner image plus up to `maxDocuments`
 * verification documents in a single multipart request.
 */
const registrationUpload = multer({
  storage,
  limits: {
    fileSize: config.vendor.uploads.maxDocumentSizeBytes,
    files: config.vendor.uploads.maxDocuments + 1,
    ...TEXT_LIMITS,
  },
  fileFilter: (req, file, cb) => {
    if (file.fieldname === 'banner_image') {
      if (!config.vendor.uploads.allowedMimeTypes.includes(file.mimetype)) {
        return reject(cb, config.vendor.uploads.allowedMimeTypes);
      }
      return cb(null, true);
    }
    if (!config.vendor.uploads.documentMimeTypes.includes(file.mimetype)) {
      return reject(cb, config.vendor.uploads.documentMimeTypes);
    }
    cb(null, true);
  },
});

/**
 * TAXI driver application: licence, national ID, vehicle registration and
 * insurance (private, images or PDF) and a profile photo (public, image).
 */
const TAXI_PRIVATE_FIELDS = ['licence', 'national_id', 'vehicle_registration', 'insurance'];
const taxiDriverUpload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => {
      try {
        cb(null, TAXI_PRIVATE_FIELDS.includes(file.fieldname) ? ensurePrivateUploadsDir() : ensureUploadsDir());
      } catch (error) {
        cb(error);
      }
    },
    filename: storage.getFilename ? storage.getFilename : (req, file, cb) => {
      const ext = EXT_BY_MIME[file.mimetype] || '';
      cb(null, `upload-${Date.now()}-${crypto.randomBytes(6).toString('hex')}${ext}`);
    },
  }),
  limits: { fileSize: config.vendor.uploads.maxDocumentSizeBytes, files: 5, ...TEXT_LIMITS },
  fileFilter: (req, file, cb) => {
    if (file.fieldname === 'profile_photo') {
      if (!config.vendor.uploads.allowedMimeTypes.includes(file.mimetype)) return reject(cb, config.vendor.uploads.allowedMimeTypes);
      return cb(null, true);
    }
    if (!TAXI_PRIVATE_FIELDS.includes(file.fieldname)) return cb(ApiError.badRequest(`Unexpected file "${file.fieldname}".`, { [file.fieldname]: 'not accepted' }));
    if (!config.vendor.uploads.documentMimeTypes.includes(file.mimetype)) return reject(cb, config.vendor.uploads.documentMimeTypes);
    return cb(null, true);
  },
});

/**
 * My Neighbour message attachment: one photo or PDF, always private (served
 * only to the chat's two people).
 */
const chatAttachmentUpload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => {
      try {
        cb(null, ensurePrivateUploadsDir());
      } catch (error) {
        cb(error);
      }
    },
    filename: (req, file, cb) => {
      const ext = EXT_BY_MIME[file.mimetype] || '';
      cb(null, `chat-${Date.now()}-${crypto.randomBytes(8).toString('hex')}${ext}`);
    },
  }),
  limits: { fileSize: config.vendor.uploads.maxDocumentSizeBytes, files: 1, ...TEXT_LIMITS },
  fileFilter: (req, file, cb) => {
    if (file.fieldname !== 'file') return cb(ApiError.badRequest(`Unexpected file "${file.fieldname}".`, { [file.fieldname]: 'not accepted' }));
    if (!config.vendor.uploads.documentMimeTypes.includes(file.mimetype)) return reject(cb, config.vendor.uploads.documentMimeTypes);
    return cb(null, true);
  },
});

/**
 * After multer saved the files: each file's real content (its first bytes)
 * must match the type the uploader claimed, so e.g. a script or web page
 * labelled "image/png" is refused. Every file of the request is deleted when
 * one fails.
 */
const verifyFileContents = (req, res, next) => {
  const files = [
    ...(req.file ? [req.file] : []),
    ...(Array.isArray(req.files) ? req.files : Object.values(req.files || {}).flat()),
  ];
  const bad = files.find((file) => {
    try {
      return detectFileMime(file.path) !== file.mimetype;
    } catch {
      return true;
    }
  });
  if (!bad) {
    // Images are saved without hidden metadata (GPS location, camera, date).
    return Promise.all(files.map((file) => stripImageFileMetadata(file.path, file.mimetype)))
      .then(() => next())
      .catch(() => {
        files.forEach((file) => fs.unlink(file.path, () => {}));
        next(ApiError.badRequest('This image could not be read. Try another one.', { image: 'unreadable image' }));
      });
  }
  files.forEach((file) => fs.unlink(file.path, () => {}));
  return next(
    ApiError.badRequest(`"${bad.originalname || bad.fieldname}" is not a real ${EXT_BY_MIME[bad.mimetype]?.slice(1).toUpperCase() || 'supported'} file.`, {
      [bad.fieldname]: 'file content does not match its type',
    })
  );
};

/** A multer instance whose single/fields/array middlewares also verify file contents. */
const withContentCheck = (instance) => ({
  single: (...args) => [instance.single(...args), verifyFileContents],
  fields: (...args) => [instance.fields(...args), verifyFileContents],
  array: (...args) => [instance.array(...args), verifyFileContents],
});

module.exports = withContentCheck(imageUpload);
module.exports.uploadsDir = uploadsDir;
module.exports.documents = withContentCheck(documentUpload);
module.exports.registration = withContentCheck(registrationUpload);
module.exports.taxiDriver = withContentCheck(taxiDriverUpload);
module.exports.chatAttachment = withContentCheck(chatAttachmentUpload);
module.exports.TAXI_PRIVATE_FIELDS = TAXI_PRIVATE_FIELDS;
