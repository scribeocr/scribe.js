// Various coordinate systems are used and there is often need to transform between them
// OCR Data Coordinate Space: coordinate system from XML data (Abbyy or Tesseract)
// Image Coordinate Space: coordinate space of a particular image
// Canvas Coordinate Space: coordinate space of canvas, used for user interactions

/**
 * @typedef {Object} BoundingBox
 * @property {number} top -
 * @property {number} left -
 * @property {number} width -
 * @property {number} height -
 */

/**
 * Rotates a bounding box by a given angle.
 *
 * @param {BoundingBox} boundingBox - The bounding box to be rotated.
 * @param {number} rotateAngle - Rotation angle in degrees.
 * @param {number} n - Page number (index 0)
 * @param {Array<PageMetrics>} pageMetrics - Page metrics for the document.
 *
 * @returns {BoundingBox} A new rotated bounding box.
 */
function rotateBoundingBox(boundingBox, rotateAngle, n, pageMetrics) {
  let angleAdjXRect = 0;
  let angleAdjYRect = 0;

  const pageDims = pageMetrics[n].dims;

  const sinAngle = Math.sin(rotateAngle * (Math.PI / 180));
  const cosAngle = Math.cos(rotateAngle * (Math.PI / 180));

  const shiftX = sinAngle * (pageDims.height * 0.5) * -1 || 0;
  const shiftY = sinAngle * ((pageDims.width - shiftX) * 0.5) || 0;

  const baselineY = boundingBox.top + boundingBox.height - boundingBox.height / 3;

  const angleAdjYInt = (1 - cosAngle) * baselineY - sinAngle * boundingBox.left;
  const angleAdjXInt = sinAngle * (baselineY - angleAdjYInt * 0.5);

  angleAdjXRect = shiftX + angleAdjXInt;
  angleAdjYRect = shiftY + angleAdjYInt;

  return {
    left: boundingBox.left - angleAdjXRect, top: boundingBox.top - angleAdjYRect, width: boundingBox.width, height: boundingBox.height,
  };
}

/**
 * Transform a bounding box from canvas coordinates to deskewed image coordinates.
 *
 * @param {BoundingBox} canvasCoords - Bounding box in canvas coordinates.
 * @param {boolean} canvasRotated - Whether the source canvas is already rotated.
 * @param {number} n - Page number (index 0).
 * @param {Array<PageMetrics>} pageMetrics - Page metrics for the document.
 * @param {number} [angle=0] - Rotation angle in degrees.
 * @returns {BoundingBox} Bounding box in deskewed image coordinates.
 */
function canvasToImage(canvasCoords, canvasRotated, n, pageMetrics, angle = 0) {
  if (canvasRotated || Math.abs(angle ?? 0) <= 0.05) {
    return {
      left: canvasCoords.left, top: canvasCoords.top, width: canvasCoords.width, height: canvasCoords.height,
    };
  }

  canvasCoords = rotateBoundingBox(canvasCoords, angle * -1, n, pageMetrics);

  // In addition to any roatation, the adjustment to the left margin (from "Auto-Standardize Left Margin" option) is applied
  return {
    left: canvasCoords.left, top: canvasCoords.top, width: canvasCoords.width, height: canvasCoords.height,
  };
}

const coords = {
  canvasToImage,
};

export default coords;
