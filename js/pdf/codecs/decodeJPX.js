/**
 * JPEG 2000 (JPX/JP2) decoder for PDF JPXDecode filter.
 *
 * Adapted from Mozilla pdf.js (Apache 2.0 license).
 */

import { ArithmeticDecoder, QeTable } from './decodeMQ.js';

/**
 * Decode JPEG 2000 (JPX) image data to raw pixels.
 * @param {Uint8Array} data - Raw JP2/JPX codestream bytes
 * @param {number} [reduceLevels] - Discard this many of the finest resolution levels.
 *   Each level halves the decoded dimensions and skips that level's inverse-wavelet and entropy-decode work.
 *   Capped at the smallest decomposition-level count any tile-component declares.
 * @param {boolean} [applyInternalPalette] - Expand an internal JP2 Palette box (pclr) into its output channels.
 *   Pass false when a PDF /Indexed colour space overrides the JP2 palette (raw indices are wanted).
 * @param {boolean} [rgba] - Return a gray or RGB image as RGBA, with a gray sample in red, green and blue and alpha 255.
 *   Only an image of one or three components with no subsampling, no image or tile offset and no internal palette is converted.
 *   Any other image keeps its raw components, and the result's `rgba` field says which form was returned.
 */
export function decodeJPX(data, reduceLevels = 0, applyInternalPalette = true, rgba = false) {
  const jpx = new JpxImage();
  try {
    jpx.parse(data, reduceLevels, rgba);
  } catch (_e) {
    console.warn('[decodeJPX] Failed to parse JPEG 2000 image data — skipping corrupt image.');
    return null;
  }
  if (!jpx.tiles) {
    console.warn('[decodeJPX] JPEG 2000 image produced no tiles — skipping corrupt image.');
    return null;
  }
  // A palette box that follows the codestream is read after the RGBA choice, so decode again for the raw samples it expands.
  if (jpx.rgba && jpx.palette) return decodeJPX(data, reduceLevels, applyInternalPalette);

  const width = jpx.width;
  const height = jpx.height;
  const components = jpx.rgba ? 4 : jpx.componentsCount;
  let pixelData;
  if (jpx.tiles.length === 1 && jpx.tiles[0].left === 0 && jpx.tiles[0].top === 0
    && jpx.tiles[0].width === width && jpx.tiles[0].height === height) {
    pixelData = jpx.tiles[0].items;
  } else {
    pixelData = new Uint8ClampedArray(width * height * components);

    for (let t = 0; t < jpx.tiles.length; t++) {
      const tile = jpx.tiles[t];
      const tileLeft = tile.left;
      const tileTop = tile.top;
      const tileWidth = tile.width;
      const tileItems = tile.items;
      const rowBytes = tileWidth * components;

      for (let y = 0; y < tile.height; y++) {
        const destRow = (tileTop + y) * width * components;
        const srcRow = y * rowBytes;
        const count = Math.min(rowBytes, pixelData.length - destRow - tileLeft * components);
        if (count > 0) {
          pixelData.set(tileItems.subarray(srcRow, srcRow + count), destRow + tileLeft * components);
        }
      }
    }
  }

  if (jpx.palette && applyInternalPalette) {
    // JP2 paletted image (I.5.3.4/I.5.3.5): the codestream holds index samples
    // that the Palette box expands into one channel per Component Mapping entry (NPC channels when no cmap box is present).
    // Callers pass applyInternalPalette=false when the PDF image supplies its own /Indexed colour space,
    // which overrides the JP2 palette and needs the raw index samples instead.
    const { columns, lut } = jpx.palette;
    const mapping = jpx.componentMapping
      || Array.from({ length: columns }, (_, c) => ({ cmp: 0, mtyp: 1, pcol: c }));
    const outChannels = mapping.length;
    const idxPrecision = jpx.componentsPrecision ? jpx.componentsPrecision[0] : 8;
    const idxShift = idxPrecision < 8 ? (8 - idxPrecision) : 0;
    const pixelCount = width * height;
    const out = new Uint8ClampedArray(pixelCount * outChannels);
    for (let i = 0; i < pixelCount; i++) {
      for (let c = 0; c < outChannels; c++) {
        const m = mapping[c];
        const sample = pixelData[i * components + m.cmp];
        if (m.mtyp === 1) {
          const index = idxShift ? (sample >> idxShift) : sample;
          out[i * outChannels + c] = lut[index * columns + m.pcol];
        } else {
          out[i * outChannels + c] = sample;
        }
      }
    }
    return {
      width, height, components: outChannels, pixelData: out, precision: new Array(outChannels).fill(8),
    };
  }

  return {
    width, height, components, pixelData, precision: jpx.componentsPrecision, rgba: jpx.rgba,
  };
}

function info() {}
function warn() {}

function log2(x) {
  if (x <= 0) return 0;
  return Math.ceil(Math.log2(x));
}

function readUint16(data, offset) {
  return (data[offset] << 8) | data[offset + 1];
}

function readUint32(data, offset) {
  return ((data[offset] << 24) | (data[offset + 1] << 16)
          | (data[offset + 2] << 8) | data[offset + 3]) >>> 0;
}

class JpxError extends Error {
  constructor(msg) {
    super(`JPX error: ${msg}`);
  }
}

const SubbandsGainLog2 = {
  LL: 0,
  LH: 1,
  HL: 1,
  HH: 2,
};

class JpxImage {
  constructor() {
    this.failOnCorruptedImage = false;
  }

  parse(data, reduceLevels = 0, rgba = false) {
    const head = readUint16(data, 0);
    // No box header, immediate start of codestream (SOC)
    if (head === 0xff4f) {
      this.parseCodestream(data, 0, data.length, reduceLevels, rgba);
      return;
    }

    let position = 0;
    const length = data.length;
    while (position < length) {
      let headerSize = 8;
      let lbox = readUint32(data, position);
      const tbox = readUint32(data, position + 4);
      position += headerSize;
      if (lbox === 1) {
        lbox = readUint32(data, position) * 4294967296
          + readUint32(data, position + 4);
        position += 8;
        headerSize += 8;
      }
      if (lbox === 0) {
        lbox = length - position + headerSize;
      }
      if (lbox < headerSize) {
        throw new JpxError('Invalid box field size');
      }
      const dataLength = lbox - headerSize;
      let jumpDataLength = true;
      switch (tbox) {
        case 0x6a703268: // 'jp2h'
          jumpDataLength = false; // parsing child boxes
          break;
        case 0x636f6c72: { // 'colr'
          // Colorspaces are not used, the CS from the PDF is used.
          const method = data[position];
          if (method === 1) {
            // enumerated colorspace
            const colorspace = readUint32(data, position + 3);
            switch (colorspace) {
              case 16: // sRGB colorspace
              case 17: // grayscale colorspace
              case 18: // YUV colorspace
                break;
              default:
                warn(`Unknown colorspace ${colorspace}`);
                break;
            }
          } else if (method === 2) {
            info('ICC profile not supported');
          }
          break;
        }
        case 0x70636c72: { // 'pclr' Palette box (I.5.3.4)
          // Maps a single index component into NPC output columns. NE entries,
          // each with NPC column samples stored entry-major (entry 0's columns, then entry 1's, ...).
          // Each Bi gives a column's bit depth (low 7 bits, value+1).
          // The sample is padded to a whole number of bytes.
          const NE = readUint16(data, position);
          const NPC = data[position + 2];
          const bitDepths = [];
          let pp = position + 3;
          for (let i = 0; i < NPC; i++) bitDepths.push((data[pp++] & 0x7f) + 1);
          const lut = new Uint8Array(NE * NPC);
          for (let j = 0; j < NE; j++) {
            for (let i = 0; i < NPC; i++) {
              const depth = bitDepths[i];
              const byteLen = Math.ceil(depth / 8);
              let v = 0;
              for (let b = 0; b < byteLen; b++) v = (v << 8) | data[pp++];
              // Normalize the column sample to 8 bits so the rest of the pipeline stays 8-bit.
              lut[j * NPC + i] = depth >= 8 ? (v >> (depth - 8)) : (v << (8 - depth));
            }
          }
          this.palette = { columns: NPC, lut };
          break;
        }
        case 0x636d6170: { // 'cmap' Component Mapping box (I.5.3.5)
          // One (CMP, MTYP, PCOL) triple per output channel.
          // MTYP 1 maps the codestream component CMP through palette column PCOL.
          // MTYP 0 uses CMP directly.
          const mapping = [];
          for (let p = position; p + 4 <= position + dataLength; p += 4) {
            mapping.push({ cmp: readUint16(data, p), mtyp: data[p + 2], pcol: data[p + 3] });
          }
          this.componentMapping = mapping;
          break;
        }
        case 0x6a703263: // 'jp2c'
          this.parseCodestream(data, position, position + dataLength, reduceLevels, rgba);
          break;
        case 0x6a502020: // 'jP\024\024'
          if (readUint32(data, position) !== 0x0d0a870a) {
            warn('Invalid JP2 signature');
          }
          break;
        // The following header types are valid but currently not used:
        case 0x6a501a1a: // 'jP\032\032'
        case 0x66747970: // 'ftyp'
        case 0x72726571: // 'rreq'
        case 0x72657320: // 'res '
        case 0x69686472: // 'ihdr'
          break;
        default: {
          const headerType = String.fromCharCode(
            (tbox >> 24) & 0xff,
            (tbox >> 16) & 0xff,
            (tbox >> 8) & 0xff,
            tbox & 0xff,
          );
          warn(`Unsupported header type ${tbox} (${headerType})`);
          break;
        }
      }
      if (jumpDataLength) {
        position += dataLength;
      }
    }
  }

  parseImageProperties(stream) {
    let newByte = stream.getByte();
    while (newByte >= 0) {
      const oldByte = newByte;
      newByte = stream.getByte();
      const code = (oldByte << 8) | newByte;
      // Image and tile size (SIZ)
      if (code === 0xff51) {
        stream.skip(4);
        const Xsiz = stream.getInt32() >>> 0;
        const Ysiz = stream.getInt32() >>> 0;
        const XOsiz = stream.getInt32() >>> 0;
        const YOsiz = stream.getInt32() >>> 0;
        stream.skip(16);
        const Csiz = stream.getUint16();
        this.width = Xsiz - XOsiz;
        this.height = Ysiz - YOsiz;
        this.componentsCount = Csiz;
        // Results are always returned as `Uint8ClampedArray`s.
        this.bitsPerComponent = 8;
        return;
      }
    }
    throw new JpxError('No size marker found in JPX stream');
  }

  parseCodestream(data, start, end, reduceLevels = 0, rgba = false) {
    const context = {};
    let doNotRecover = false;
    try {
      let position = start;
      while (position + 1 < end) {
        const code = readUint16(data, position);
        position += 2;

        let length = 0;
        let j;
        let sqcd;
        let spqcds;
        let spqcdSize;
        let scalarExpounded;
        let tile;
        switch (code) {
          case 0xff4f: // Start of codestream (SOC)
            context.mainHeader = true;
            break;
          case 0xffd9: // End of codestream (EOC)
            break;
          case 0xff51: { // Image and tile size (SIZ)
            length = readUint16(data, position);
            const siz = {};
            siz.Xsiz = readUint32(data, position + 4);
            siz.Ysiz = readUint32(data, position + 8);
            siz.XOsiz = readUint32(data, position + 12);
            siz.YOsiz = readUint32(data, position + 16);
            siz.XTsiz = readUint32(data, position + 20);
            siz.YTsiz = readUint32(data, position + 24);
            siz.XTOsiz = readUint32(data, position + 28);
            siz.YTOsiz = readUint32(data, position + 32);
            const componentsCount = readUint16(data, position + 36);
            siz.Csiz = componentsCount;
            const components = [];
            j = position + 38;
            for (let i = 0; i < componentsCount; i++) {
              const component = {
                precision: (data[j] & 0x7f) + 1,
                isSigned: !!(data[j] & 0x80),
                XRsiz: data[j + 1],
                YRsiz: data[j + 2],
              };
              j += 3;
              calculateComponentDimensions(component, siz);
              components.push(component);
            }
            context.SIZ = siz;
            context.components = components;
            calculateTileGrids(context, components);
            context.QCC = [];
            context.COC = [];
            break;
          }
          case 0xff5c: { // Quantization default (QCD)
            length = readUint16(data, position);
            const qcd = {};
            j = position + 2;
            sqcd = data[j++];
            switch (sqcd & 0x1f) {
              case 0:
                spqcdSize = 8;
                scalarExpounded = true;
                break;
              case 1:
                spqcdSize = 16;
                scalarExpounded = false;
                break;
              case 2:
                spqcdSize = 16;
                scalarExpounded = true;
                break;
              default:
                throw new Error(`Invalid SQcd value ${sqcd}`);
            }
            qcd.noQuantization = spqcdSize === 8;
            qcd.scalarExpounded = scalarExpounded;
            qcd.guardBits = sqcd >> 5;
            spqcds = [];
            while (j < length + position) {
              const spqcd = {};
              if (spqcdSize === 8) {
                spqcd.epsilon = data[j++] >> 3;
                spqcd.mu = 0;
              } else {
                spqcd.epsilon = data[j] >> 3;
                spqcd.mu = ((data[j] & 0x7) << 8) | data[j + 1];
                j += 2;
              }
              spqcds.push(spqcd);
            }
            qcd.SPqcds = spqcds;
            if (context.mainHeader) {
              context.QCD = qcd;
            } else {
              context.currentTile.QCD = qcd;
              context.currentTile.QCC = [];
            }
            break;
          }
          case 0xff5d: { // Quantization component (QCC)
            length = readUint16(data, position);
            const qcc = {};
            j = position + 2;
            let cqcc;
            if (context.SIZ.Csiz < 257) {
              cqcc = data[j++];
            } else {
              cqcc = readUint16(data, j);
              j += 2;
            }
            sqcd = data[j++];
            switch (sqcd & 0x1f) {
              case 0:
                spqcdSize = 8;
                scalarExpounded = true;
                break;
              case 1:
                spqcdSize = 16;
                scalarExpounded = false;
                break;
              case 2:
                spqcdSize = 16;
                scalarExpounded = true;
                break;
              default:
                throw new Error(`Invalid SQcd value ${sqcd}`);
            }
            qcc.noQuantization = spqcdSize === 8;
            qcc.scalarExpounded = scalarExpounded;
            qcc.guardBits = sqcd >> 5;
            spqcds = [];
            while (j < length + position) {
              const spqcd = {};
              if (spqcdSize === 8) {
                spqcd.epsilon = data[j++] >> 3;
                spqcd.mu = 0;
              } else {
                spqcd.epsilon = data[j] >> 3;
                spqcd.mu = ((data[j] & 0x7) << 8) | data[j + 1];
                j += 2;
              }
              spqcds.push(spqcd);
            }
            qcc.SPqcds = spqcds;
            if (context.mainHeader) {
              context.QCC[cqcc] = qcc;
            } else {
              context.currentTile.QCC[cqcc] = qcc;
            }
            break;
          }
          case 0xff52: { // Coding style default (COD)
            length = readUint16(data, position);
            const cod = {};
            j = position + 2;
            const scod = data[j++];
            cod.entropyCoderWithCustomPrecincts = !!(scod & 1);
            cod.sopMarkerUsed = !!(scod & 2);
            cod.ephMarkerUsed = !!(scod & 4);
            cod.progressionOrder = data[j++];
            cod.layersCount = readUint16(data, j);
            j += 2;
            cod.multipleComponentTransform = data[j++];

            cod.decompositionLevelsCount = data[j++];
            cod.xcb = (data[j++] & 0xf) + 2;
            cod.ycb = (data[j++] & 0xf) + 2;
            const blockStyle = data[j++];
            cod.selectiveArithmeticCodingBypass = !!(blockStyle & 1);
            cod.resetContextProbabilities = !!(blockStyle & 2);
            cod.terminationOnEachCodingPass = !!(blockStyle & 4);
            cod.verticallyCausalContext = !!(blockStyle & 8);
            cod.predictableTermination = !!(blockStyle & 16);
            cod.segmentationSymbolUsed = !!(blockStyle & 32);
            cod.reversibleTransformation = data[j++];
            if (cod.entropyCoderWithCustomPrecincts) {
              const precinctsSizes = [];
              while (j < length + position) {
                const precinctsSize = data[j++];
                precinctsSizes.push({
                  PPx: precinctsSize & 0xf,
                  PPy: precinctsSize >> 4,
                });
              }
              cod.precinctsSizes = precinctsSizes;
            }
            if (cod.selectiveArithmeticCodingBypass) {
              // D.6: from the fifth bit-plane on, the significance and refinement
              // passes skip the arithmetic coder (raw bits). Not implemented.
              doNotRecover = true;
              warn('JPX: Unsupported COD option (selectiveArithmeticCodingBypass).');
            }
            if (context.mainHeader) {
              context.COD = cod;
            } else {
              context.currentTile.COD = cod;
              context.currentTile.COC = [];
            }
            break;
          }
          case 0xff90: // Start of tile-part (SOT)
            length = readUint16(data, position);
            tile = {};
            tile.index = readUint16(data, position + 2);
            tile.length = readUint32(data, position + 4);
            tile.dataEnd = tile.length + position - 2;
            if (tile.length === 0) {
              // A.4.2: a length of 0 marks the codestream's last tile-part, which runs to the EOC marker.
              tile.dataEnd = readUint16(data, end - 2) === 0xffd9 ? end - 2 : end;
            }
            tile.partIndex = data[position + 8];
            tile.partsCount = data[position + 9];

            context.mainHeader = false;
            if (tile.partIndex === 0) {
              // reset component specific settings
              tile.COD = context.COD;
              tile.COC = context.COC.slice(0); // clone of the global COC
              tile.QCD = context.QCD;
              tile.QCC = context.QCC.slice(0); // clone of the global COC
            }
            context.currentTile = tile;
            break;
          case 0xff93: // Start of data (SOD)
            tile = context.currentTile;
            if (tile.partIndex === 0) {
              initializeTile(context, tile.index);
              buildPackets(context);
            }

            // moving to the end of the data
            length = tile.dataEnd - position;
            if (length < 0) {
              throw new JpxError('Tile-part length ends before its data');
            }
            parseTilePackets(context, data, position, length);
            break;
          case 0xff53: // Coding style component (COC)
            warn('JPX: Codestream code 0xFF53 (COC) is not implemented.');
          /* falls through */
          case 0xff55: // Tile-part lengths, main header (TLM)
          case 0xff57: // Packet length, main header (PLM)
          case 0xff58: // Packet length, tile-part header (PLT)
          case 0xff64: // Comment (COM)
            length = readUint16(data, position);
            // skipping content
            break;
          default:
            throw new Error(`Unknown codestream code: ${code.toString(16)}`);
        }
        position += length;
      }
    } catch (e) {
      if (doNotRecover || this.failOnCorruptedImage) {
        throw new JpxError(e.message);
      } else {
        warn(`JPX: Trying to recover from: "${e.message}".`);
      }
    }
    // A tile-part COD may declare fewer decomposition levels than the main header, and reducing tiles by different factors would misalign the reduced tile grid.
    let effectiveReduce = reduceLevels > 0 ? reduceLevels : 0;
    if (effectiveReduce > 0) {
      for (let t = 0; t < context.tiles.length; t++) {
        const tileComponents = context.tiles[t].components;
        for (let c = 0; c < tileComponents.length; c++) {
          const levels = tileComponents[c].codingStyleParameters.decompositionLevelsCount;
          if (levels < effectiveReduce) effectiveReduce = levels;
        }
      }
    }
    // Nonzero origins can leave uncovered zero-alpha pixels in pixelData, and subsampling gives components different plane sizes.
    const siz = context.SIZ;
    this.rgba = rgba && !this.palette && (siz.Csiz === 1 || siz.Csiz === 3)
      && siz.XOsiz === 0 && siz.YOsiz === 0 && siz.XTOsiz === 0 && siz.YTOsiz === 0
      && context.components.every((c) => c.XRsiz === 1 && c.YRsiz === 1);
    this.tiles = transformComponents(context, effectiveReduce, this.rgba);
    this.width = context.SIZ.Xsiz - context.SIZ.XOsiz;
    this.height = context.SIZ.Ysiz - context.SIZ.YOsiz;
    if (effectiveReduce > 0) {
      // Tiles are placed at absolute reduced-grid coordinates, so cover the furthest tile edge rather than ceil-dividing the SIZ extent.
      let w = 0;
      let h = 0;
      for (let t = 0; t < this.tiles.length; t++) {
        w = Math.max(w, this.tiles[t].left + this.tiles[t].width);
        h = Math.max(h, this.tiles[t].top + this.tiles[t].height);
      }
      this.width = w;
      this.height = h;
    }
    this.componentsCount = context.SIZ.Csiz;
    // Per-component bit depth (SIZ Ssiz). Decoded samples are MSB-aligned to 8 bits,
    // so a consumer needing raw values (e.g. an Indexed palette index) must reverse that alignment.
    this.componentsPrecision = context.components ? context.components.map((c) => c.precision) : [];
  }
}

function calculateComponentDimensions(component, siz) {
  component.x0 = Math.ceil(siz.XOsiz / component.XRsiz);
  component.x1 = Math.ceil(siz.Xsiz / component.XRsiz);
  component.y0 = Math.ceil(siz.YOsiz / component.YRsiz);
  component.y1 = Math.ceil(siz.Ysiz / component.YRsiz);
  component.width = component.x1 - component.x0;
  component.height = component.y1 - component.y0;
}

function calculateTileGrids(context, components) {
  const siz = context.SIZ;
  const tiles = [];
  const numXtiles = Math.ceil((siz.Xsiz - siz.XTOsiz) / siz.XTsiz);
  const numYtiles = Math.ceil((siz.Ysiz - siz.YTOsiz) / siz.YTsiz);
  for (let q = 0; q < numYtiles; q++) {
    for (let p = 0; p < numXtiles; p++) {
      const tile = {};
      tile.tx0 = Math.max(siz.XTOsiz + p * siz.XTsiz, siz.XOsiz);
      tile.ty0 = Math.max(siz.YTOsiz + q * siz.YTsiz, siz.YOsiz);
      tile.tx1 = Math.min(siz.XTOsiz + (p + 1) * siz.XTsiz, siz.Xsiz);
      tile.ty1 = Math.min(siz.YTOsiz + (q + 1) * siz.YTsiz, siz.Ysiz);
      tile.width = tile.tx1 - tile.tx0;
      tile.height = tile.ty1 - tile.ty0;
      tile.components = [];
      tiles.push(tile);
    }
  }
  context.tiles = tiles;

  const componentsCount = siz.Csiz;
  for (let i = 0, ii = componentsCount; i < ii; i++) {
    const component = components[i];
    for (let j = 0, jj = tiles.length; j < jj; j++) {
      const tileComponent = {};
      const tile = tiles[j];
      tileComponent.tcx0 = Math.ceil(tile.tx0 / component.XRsiz);
      tileComponent.tcy0 = Math.ceil(tile.ty0 / component.YRsiz);
      tileComponent.tcx1 = Math.ceil(tile.tx1 / component.XRsiz);
      tileComponent.tcy1 = Math.ceil(tile.ty1 / component.YRsiz);
      tileComponent.width = tileComponent.tcx1 - tileComponent.tcx0;
      tileComponent.height = tileComponent.tcy1 - tileComponent.tcy0;
      tile.components[i] = tileComponent;
    }
  }
}

function getBlocksDimensions(context, component, r) {
  const codOrCoc = component.codingStyleParameters;
  const result = {};
  if (!codOrCoc.entropyCoderWithCustomPrecincts) {
    result.PPx = 15;
    result.PPy = 15;
  } else {
    result.PPx = codOrCoc.precinctsSizes[r].PPx;
    result.PPy = codOrCoc.precinctsSizes[r].PPy;
  }
  result.xcb_ = r > 0
    ? Math.min(codOrCoc.xcb, result.PPx - 1)
    : Math.min(codOrCoc.xcb, result.PPx);
  result.ycb_ = r > 0
    ? Math.min(codOrCoc.ycb, result.PPy - 1)
    : Math.min(codOrCoc.ycb, result.PPy);
  return result;
}

function buildPrecincts(context, resolution, dimensions) {
  const precinctWidth = 1 << dimensions.PPx;
  const precinctHeight = 1 << dimensions.PPy;
  const isZeroRes = resolution.resLevel === 0;
  const precinctWidthInSubband = 1 << (dimensions.PPx + (isZeroRes ? 0 : -1));
  const precinctHeightInSubband = 1 << (dimensions.PPy + (isZeroRes ? 0 : -1));
  const numprecinctswide = resolution.trx1 > resolution.trx0
    ? Math.ceil(resolution.trx1 / precinctWidth)
        - Math.floor(resolution.trx0 / precinctWidth)
    : 0;
  const numprecinctshigh = resolution.try1 > resolution.try0
    ? Math.ceil(resolution.try1 / precinctHeight)
        - Math.floor(resolution.try0 / precinctHeight)
    : 0;
  const numprecincts = numprecinctswide * numprecinctshigh;

  resolution.precinctParameters = {
    precinctWidth,
    precinctHeight,
    numprecinctswide,
    numprecinctshigh,
    numprecincts,
    precinctWidthInSubband,
    precinctHeightInSubband,
  };
}

function buildCodeblocks(context, subband, dimensions) {
  const xcb_ = dimensions.xcb_;
  const ycb_ = dimensions.ycb_;
  const codeblockWidth = 1 << xcb_;
  const codeblockHeight = 1 << ycb_;
  const cbx0 = subband.tbx0 >> xcb_;
  const cby0 = subband.tby0 >> ycb_;
  const cbx1 = (subband.tbx1 + codeblockWidth - 1) >> xcb_;
  const cby1 = (subband.tby1 + codeblockHeight - 1) >> ycb_;
  const precinctParameters = subband.resolution.precinctParameters;
  const codeblocks = [];
  const precincts = [];
  for (let j = cby0; j < cby1; j++) {
    for (let i = cbx0; i < cbx1; i++) {
      const codeblock = {
        cbx: i,
        cby: j,
        tbx0: codeblockWidth * i,
        tby0: codeblockHeight * j,
        tbx1: codeblockWidth * (i + 1),
        tby1: codeblockHeight * (j + 1),
      };

      codeblock.tbx0_ = Math.max(subband.tbx0, codeblock.tbx0);
      codeblock.tby0_ = Math.max(subband.tby0, codeblock.tby0);
      codeblock.tbx1_ = Math.min(subband.tbx1, codeblock.tbx1);
      codeblock.tby1_ = Math.min(subband.tby1, codeblock.tby1);

      const pi = Math.floor(
        (codeblock.tbx0_ - subband.tbx0)
          / precinctParameters.precinctWidthInSubband,
      );
      const pj = Math.floor(
        (codeblock.tby0_ - subband.tby0)
          / precinctParameters.precinctHeightInSubband,
      );
      const precinctNumber = pi + pj * precinctParameters.numprecinctswide;

      codeblock.precinctNumber = precinctNumber;
      codeblock.subbandType = subband.type;
      codeblock.Lblock = 3;

      if (
        codeblock.tbx1_ <= codeblock.tbx0_
        || codeblock.tby1_ <= codeblock.tby0_
      ) {
        continue;
      }
      codeblocks.push(codeblock);
      // building precinct for the sub-band
      let precinct = precincts[precinctNumber];
      if (precinct !== undefined) {
        if (i < precinct.cbxMin) {
          precinct.cbxMin = i;
        } else if (i > precinct.cbxMax) {
          precinct.cbxMax = i;
        }
        if (j < precinct.cbyMin) {
          precinct.cbxMin = j;
        } else if (j > precinct.cbyMax) {
          precinct.cbyMax = j;
        }
      } else {
        precinct = {
          cbxMin: i,
          cbyMin: j,
          cbxMax: i,
          cbyMax: j,
        };
        precincts[precinctNumber] = precinct;
      }
      codeblock.precinct = precinct;
    }
  }
  subband.codeblockParameters = {
    codeblockWidth: xcb_,
    codeblockHeight: ycb_,
    numcodeblockwide: cbx1 - cbx0 + 1,
    numcodeblockhigh: cby1 - cby0 + 1,
  };
  subband.codeblocks = codeblocks;
  subband.precincts = precincts;
}

function createPacket(resolution, precinctNumber, layerNumber) {
  const precinctCodeblocks = [];
  const subbands = resolution.subbands;
  for (let i = 0, ii = subbands.length; i < ii; i++) {
    const subband = subbands[i];
    const codeblocks = subband.codeblocks;
    for (let j = 0, jj = codeblocks.length; j < jj; j++) {
      const codeblock = codeblocks[j];
      if (codeblock.precinctNumber !== precinctNumber) {
        continue;
      }
      precinctCodeblocks.push(codeblock);
    }
  }
  return {
    layerNumber,
    codeblocks: precinctCodeblocks,
  };
}

class LayerResolutionComponentPositionIterator {
  constructor(context) {
    const siz = context.SIZ;
    const tileIndex = context.currentTile.index;
    const tile = context.tiles[tileIndex];
    const layersCount = tile.codingStyleDefaultParameters.layersCount;
    const componentsCount = siz.Csiz;
    let maxDecompositionLevelsCount = 0;
    for (let q = 0; q < componentsCount; q++) {
      maxDecompositionLevelsCount = Math.max(
        maxDecompositionLevelsCount,
        tile.components[q].codingStyleParameters.decompositionLevelsCount,
      );
    }

    this._tile = tile;
    this._layersCount = layersCount;
    this._componentsCount = componentsCount;
    this._maxDecompositionLevelsCount = maxDecompositionLevelsCount;
    this._l = 0;
    this._r = 0;
    this._i = 0;
    this._k = 0;
  }

  nextPacket() {
    const tile = this._tile;
    const layersCount = this._layersCount;
    const componentsCount = this._componentsCount;
    const maxDecompositionLevelsCount = this._maxDecompositionLevelsCount;
    for (; this._l < layersCount; this._l++) {
      for (; this._r <= maxDecompositionLevelsCount; this._r++) {
        for (; this._i < componentsCount; this._i++) {
          const component = tile.components[this._i];
          if (this._r > component.codingStyleParameters.decompositionLevelsCount) {
            continue;
          }

          const resolution = component.resolutions[this._r];
          const numprecincts = resolution.precinctParameters.numprecincts;
          for (; this._k < numprecincts;) {
            const packet = createPacket(resolution, this._k, this._l);
            this._k++;
            return packet;
          }
          this._k = 0;
        }
        this._i = 0;
      }
      this._r = 0;
    }
    throw new JpxError('Out of packets');
  }
}

class ResolutionLayerComponentPositionIterator {
  constructor(context) {
    const siz = context.SIZ;
    const tileIndex = context.currentTile.index;
    const tile = context.tiles[tileIndex];
    const layersCount = tile.codingStyleDefaultParameters.layersCount;
    const componentsCount = siz.Csiz;
    let maxDecompositionLevelsCount = 0;
    for (let q = 0; q < componentsCount; q++) {
      maxDecompositionLevelsCount = Math.max(
        maxDecompositionLevelsCount,
        tile.components[q].codingStyleParameters.decompositionLevelsCount,
      );
    }

    this._tile = tile;
    this._layersCount = layersCount;
    this._componentsCount = componentsCount;
    this._maxDecompositionLevelsCount = maxDecompositionLevelsCount;
    this._r = 0;
    this._l = 0;
    this._i = 0;
    this._k = 0;
  }

  nextPacket() {
    const tile = this._tile;
    const layersCount = this._layersCount;
    const componentsCount = this._componentsCount;
    const maxDecompositionLevelsCount = this._maxDecompositionLevelsCount;
    for (; this._r <= maxDecompositionLevelsCount; this._r++) {
      for (; this._l < layersCount; this._l++) {
        for (; this._i < componentsCount; this._i++) {
          const component = tile.components[this._i];
          if (this._r > component.codingStyleParameters.decompositionLevelsCount) {
            continue;
          }

          const resolution = component.resolutions[this._r];
          const numprecincts = resolution.precinctParameters.numprecincts;
          for (; this._k < numprecincts;) {
            const packet = createPacket(resolution, this._k, this._l);
            this._k++;
            return packet;
          }
          this._k = 0;
        }
        this._i = 0;
      }
      this._l = 0;
    }
    throw new JpxError('Out of packets');
  }
}

class ResolutionPositionComponentLayerIterator {
  constructor(context) {
    const siz = context.SIZ;
    const tileIndex = context.currentTile.index;
    const tile = context.tiles[tileIndex];
    const layersCount = tile.codingStyleDefaultParameters.layersCount;
    const componentsCount = siz.Csiz;
    let maxDecompositionLevelsCount = 0;
    for (let c = 0; c < componentsCount; c++) {
      const component = tile.components[c];
      maxDecompositionLevelsCount = Math.max(
        maxDecompositionLevelsCount,
        component.codingStyleParameters.decompositionLevelsCount,
      );
    }
    const maxNumPrecinctsInLevel = new Int32Array(maxDecompositionLevelsCount + 1);
    for (let r = 0; r <= maxDecompositionLevelsCount; ++r) {
      let maxNumPrecincts = 0;
      for (let c = 0; c < componentsCount; ++c) {
        const resolutions = tile.components[c].resolutions;
        if (r < resolutions.length) {
          maxNumPrecincts = Math.max(
            maxNumPrecincts,
            resolutions[r].precinctParameters.numprecincts,
          );
        }
      }
      maxNumPrecinctsInLevel[r] = maxNumPrecincts;
    }

    this._tile = tile;
    this._layersCount = layersCount;
    this._componentsCount = componentsCount;
    this._maxDecompositionLevelsCount = maxDecompositionLevelsCount;
    this._maxNumPrecinctsInLevel = maxNumPrecinctsInLevel;
    this._l = 0;
    this._r = 0;
    this._c = 0;
    this._p = 0;
  }

  nextPacket() {
    const tile = this._tile;
    const layersCount = this._layersCount;
    const componentsCount = this._componentsCount;
    const maxDecompositionLevelsCount = this._maxDecompositionLevelsCount;
    const maxNumPrecinctsInLevel = this._maxNumPrecinctsInLevel;
    for (; this._r <= maxDecompositionLevelsCount; this._r++) {
      for (; this._p < maxNumPrecinctsInLevel[this._r]; this._p++) {
        for (; this._c < componentsCount; this._c++) {
          const component = tile.components[this._c];
          if (this._r > component.codingStyleParameters.decompositionLevelsCount) {
            continue;
          }
          const resolution = component.resolutions[this._r];
          const numprecincts = resolution.precinctParameters.numprecincts;
          if (this._p >= numprecincts) {
            continue;
          }
          for (; this._l < layersCount;) {
            const packet = createPacket(resolution, this._p, this._l);
            this._l++;
            return packet;
          }
          this._l = 0;
        }
        this._c = 0;
      }
      this._p = 0;
    }
    throw new JpxError('Out of packets');
  }
}

class PositionComponentResolutionLayerIterator {
  constructor(context) {
    const siz = context.SIZ;
    const tileIndex = context.currentTile.index;
    const tile = context.tiles[tileIndex];
    const layersCount = tile.codingStyleDefaultParameters.layersCount;
    const componentsCount = siz.Csiz;
    const precinctsSizes = getPrecinctSizesInImageScale(tile);

    this._tile = tile;
    this._layersCount = layersCount;
    this._componentsCount = componentsCount;
    this._precinctsSizes = precinctsSizes;
    this._precinctsIterationSizes = precinctsSizes;
    this._l = 0;
    this._r = 0;
    this._c = 0;
    this._px = 0;
    this._py = 0;
  }

  nextPacket() {
    const tile = this._tile;
    const layersCount = this._layersCount;
    const componentsCount = this._componentsCount;
    const precinctsSizes = this._precinctsSizes;
    const precinctsIterationSizes = this._precinctsIterationSizes;
    for (; this._py < precinctsIterationSizes.maxNumHigh; this._py++) {
      for (; this._px < precinctsIterationSizes.maxNumWide; this._px++) {
        for (; this._c < componentsCount; this._c++) {
          const component = tile.components[this._c];
          const decompositionLevelsCount = component.codingStyleParameters.decompositionLevelsCount;
          for (; this._r <= decompositionLevelsCount; this._r++) {
            const resolution = component.resolutions[this._r];
            const sizeInImageScale = precinctsSizes.components[this._c].resolutions[this._r];
            const k = getPrecinctIndexIfExist(
              this._px,
              this._py,
              sizeInImageScale,
              precinctsIterationSizes,
              resolution,
            );
            if (k === null) {
              continue;
            }
            for (; this._l < layersCount;) {
              const packet = createPacket(resolution, k, this._l);
              this._l++;
              return packet;
            }
            this._l = 0;
          }
          this._r = 0;
        }
        this._c = 0;
      }
      this._px = 0;
    }
    throw new JpxError('Out of packets');
  }
}

class ComponentPositionResolutionLayerIterator {
  constructor(context) {
    const siz = context.SIZ;
    const tileIndex = context.currentTile.index;
    const tile = context.tiles[tileIndex];
    const layersCount = tile.codingStyleDefaultParameters.layersCount;
    const componentsCount = siz.Csiz;
    const precinctsSizes = getPrecinctSizesInImageScale(tile);

    this._tile = tile;
    this._layersCount = layersCount;
    this._componentsCount = componentsCount;
    this._precinctsSizes = precinctsSizes;
    this._l = 0;
    this._r = 0;
    this._c = 0;
    this._px = 0;
    this._py = 0;
  }

  nextPacket() {
    const tile = this._tile;
    const layersCount = this._layersCount;
    const componentsCount = this._componentsCount;
    const precinctsSizes = this._precinctsSizes;
    for (; this._c < componentsCount; ++this._c) {
      const component = tile.components[this._c];
      const precinctsIterationSizes = precinctsSizes.components[this._c];
      const decompositionLevelsCount = component.codingStyleParameters.decompositionLevelsCount;
      for (; this._py < precinctsIterationSizes.maxNumHigh; this._py++) {
        for (; this._px < precinctsIterationSizes.maxNumWide; this._px++) {
          for (; this._r <= decompositionLevelsCount; this._r++) {
            const resolution = component.resolutions[this._r];
            const sizeInImageScale = precinctsIterationSizes.resolutions[this._r];
            const k = getPrecinctIndexIfExist(
              this._px,
              this._py,
              sizeInImageScale,
              precinctsIterationSizes,
              resolution,
            );
            if (k === null) {
              continue;
            }
            for (; this._l < layersCount;) {
              const packet = createPacket(resolution, k, this._l);
              this._l++;
              return packet;
            }
            this._l = 0;
          }
          this._r = 0;
        }
        this._px = 0;
      }
      this._py = 0;
    }
    throw new JpxError('Out of packets');
  }
}

function getPrecinctIndexIfExist(
  pxIndex,
  pyIndex,
  sizeInImageScale,
  precinctIterationSizes,
  resolution,
) {
  const posX = pxIndex * precinctIterationSizes.minWidth;
  const posY = pyIndex * precinctIterationSizes.minHeight;
  if (
    posX % sizeInImageScale.width !== 0
    || posY % sizeInImageScale.height !== 0
  ) {
    return null;
  }
  const startPrecinctRowIndex = (posY / sizeInImageScale.width)
    * resolution.precinctParameters.numprecinctswide;
  return posX / sizeInImageScale.height + startPrecinctRowIndex;
}

function getPrecinctSizesInImageScale(tile) {
  const componentsCount = tile.components.length;
  let minWidth = Number.MAX_VALUE;
  let minHeight = Number.MAX_VALUE;
  let maxNumWide = 0;
  let maxNumHigh = 0;
  const sizePerComponent = new Array(componentsCount);
  for (let c = 0; c < componentsCount; c++) {
    const component = tile.components[c];
    const decompositionLevelsCount = component.codingStyleParameters.decompositionLevelsCount;
    const sizePerResolution = new Array(decompositionLevelsCount + 1);
    let minWidthCurrentComponent = Number.MAX_VALUE;
    let minHeightCurrentComponent = Number.MAX_VALUE;
    let maxNumWideCurrentComponent = 0;
    let maxNumHighCurrentComponent = 0;
    let scale = 1;
    for (let r = decompositionLevelsCount; r >= 0; --r) {
      const resolution = component.resolutions[r];
      const widthCurrentResolution = scale * resolution.precinctParameters.precinctWidth;
      const heightCurrentResolution = scale * resolution.precinctParameters.precinctHeight;
      minWidthCurrentComponent = Math.min(
        minWidthCurrentComponent,
        widthCurrentResolution,
      );
      minHeightCurrentComponent = Math.min(
        minHeightCurrentComponent,
        heightCurrentResolution,
      );
      maxNumWideCurrentComponent = Math.max(
        maxNumWideCurrentComponent,
        resolution.precinctParameters.numprecinctswide,
      );
      maxNumHighCurrentComponent = Math.max(
        maxNumHighCurrentComponent,
        resolution.precinctParameters.numprecinctshigh,
      );
      sizePerResolution[r] = {
        width: widthCurrentResolution,
        height: heightCurrentResolution,
      };
      scale <<= 1;
    }
    minWidth = Math.min(minWidth, minWidthCurrentComponent);
    minHeight = Math.min(minHeight, minHeightCurrentComponent);
    maxNumWide = Math.max(maxNumWide, maxNumWideCurrentComponent);
    maxNumHigh = Math.max(maxNumHigh, maxNumHighCurrentComponent);
    sizePerComponent[c] = {
      resolutions: sizePerResolution,
      minWidth: minWidthCurrentComponent,
      minHeight: minHeightCurrentComponent,
      maxNumWide: maxNumWideCurrentComponent,
      maxNumHigh: maxNumHighCurrentComponent,
    };
  }
  return {
    components: sizePerComponent,
    minWidth,
    minHeight,
    maxNumWide,
    maxNumHigh,
  };
}

function buildPackets(context) {
  const siz = context.SIZ;
  const tileIndex = context.currentTile.index;
  const tile = context.tiles[tileIndex];
  const componentsCount = siz.Csiz;
  for (let c = 0; c < componentsCount; c++) {
    const component = tile.components[c];
    const decompositionLevelsCount = component.codingStyleParameters.decompositionLevelsCount;
    const resolutions = [];
    const subbands = [];
    for (let r = 0; r <= decompositionLevelsCount; r++) {
      const blocksDimensions = getBlocksDimensions(context, component, r);
      const resolution = {};
      const scale = 1 << (decompositionLevelsCount - r);
      resolution.trx0 = Math.ceil(component.tcx0 / scale);
      resolution.try0 = Math.ceil(component.tcy0 / scale);
      resolution.trx1 = Math.ceil(component.tcx1 / scale);
      resolution.try1 = Math.ceil(component.tcy1 / scale);
      resolution.resLevel = r;
      buildPrecincts(context, resolution, blocksDimensions);
      resolutions.push(resolution);

      let subband;
      if (r === 0) {
        // one sub-band (LL) with last decomposition
        subband = {};
        subband.type = 'LL';
        subband.tbx0 = Math.ceil(component.tcx0 / scale);
        subband.tby0 = Math.ceil(component.tcy0 / scale);
        subband.tbx1 = Math.ceil(component.tcx1 / scale);
        subband.tby1 = Math.ceil(component.tcy1 / scale);
        subband.resolution = resolution;
        buildCodeblocks(context, subband, blocksDimensions);
        subbands.push(subband);
        resolution.subbands = [subband];
      } else {
        const bscale = 1 << (decompositionLevelsCount - r + 1);
        const resolutionSubbands = [];
        // three sub-bands (HL, LH and HH) with rest of decompositions
        subband = {};
        subband.type = 'HL';
        subband.tbx0 = Math.ceil(component.tcx0 / bscale - 0.5);
        subband.tby0 = Math.ceil(component.tcy0 / bscale);
        subband.tbx1 = Math.ceil(component.tcx1 / bscale - 0.5);
        subband.tby1 = Math.ceil(component.tcy1 / bscale);
        subband.resolution = resolution;
        buildCodeblocks(context, subband, blocksDimensions);
        subbands.push(subband);
        resolutionSubbands.push(subband);

        subband = {};
        subband.type = 'LH';
        subband.tbx0 = Math.ceil(component.tcx0 / bscale);
        subband.tby0 = Math.ceil(component.tcy0 / bscale - 0.5);
        subband.tbx1 = Math.ceil(component.tcx1 / bscale);
        subband.tby1 = Math.ceil(component.tcy1 / bscale - 0.5);
        subband.resolution = resolution;
        buildCodeblocks(context, subband, blocksDimensions);
        subbands.push(subband);
        resolutionSubbands.push(subband);

        subband = {};
        subband.type = 'HH';
        subband.tbx0 = Math.ceil(component.tcx0 / bscale - 0.5);
        subband.tby0 = Math.ceil(component.tcy0 / bscale - 0.5);
        subband.tbx1 = Math.ceil(component.tcx1 / bscale - 0.5);
        subband.tby1 = Math.ceil(component.tcy1 / bscale - 0.5);
        subband.resolution = resolution;
        buildCodeblocks(context, subband, blocksDimensions);
        subbands.push(subband);
        resolutionSubbands.push(subband);

        resolution.subbands = resolutionSubbands;
      }
    }
    component.resolutions = resolutions;
    component.subbands = subbands;
  }
  const progressionOrder = tile.codingStyleDefaultParameters.progressionOrder;
  switch (progressionOrder) {
    case 0:
      tile.packetsIterator = new LayerResolutionComponentPositionIterator(context);
      break;
    case 1:
      tile.packetsIterator = new ResolutionLayerComponentPositionIterator(context);
      break;
    case 2:
      tile.packetsIterator = new ResolutionPositionComponentLayerIterator(context);
      break;
    case 3:
      tile.packetsIterator = new PositionComponentResolutionLayerIterator(context);
      break;
    case 4:
      tile.packetsIterator = new ComponentPositionResolutionLayerIterator(context);
      break;
    default:
      throw new JpxError(`Unsupported progression order ${progressionOrder}`);
  }
}

function parseTilePackets(context, data, offset, dataLength) {
  let position = 0;
  let buffer;
  let bufferSize = 0;
  let skipNextBit = false;

  function readBits(count) {
    while (bufferSize < count) {
      const b = data[offset + position];
      position++;
      if (skipNextBit) {
        buffer = (buffer << 7) | b;
        bufferSize += 7;
        skipNextBit = false;
      } else {
        buffer = (buffer << 8) | b;
        bufferSize += 8;
      }
      if (b === 0xff) {
        skipNextBit = true;
      }
    }
    bufferSize -= count;
    return (buffer >>> bufferSize) & ((1 << count) - 1);
  }
  function skipMarkerIfEqual(value) {
    if (
      data[offset + position - 1] === 0xff
      && data[offset + position] === value
    ) {
      skipBytes(1);
      return true;
    } if (
      data[offset + position] === 0xff
      && data[offset + position + 1] === value
    ) {
      skipBytes(2);
      return true;
    }
    return false;
  }
  function skipBytes(count) {
    position += count;
  }
  function alignToByte() {
    bufferSize = 0;
    if (skipNextBit) {
      position++;
      skipNextBit = false;
    }
  }
  function readCodingpasses() {
    if (readBits(1) === 0) {
      return 1;
    }
    if (readBits(1) === 0) {
      return 2;
    }
    let value = readBits(2);
    if (value < 3) {
      return value + 3;
    }
    value = readBits(5);
    if (value < 31) {
      return value + 6;
    }
    value = readBits(7);
    return value + 37;
  }
  const tileIndex = context.currentTile.index;
  const tile = context.tiles[tileIndex];
  const sopMarkerUsed = context.COD.sopMarkerUsed;
  const ephMarkerUsed = context.COD.ephMarkerUsed;
  const terminationOnEachCodingPass = context.COD.terminationOnEachCodingPass;
  const packetsIterator = tile.packetsIterator;
  while (position < dataLength) {
    alignToByte();
    if (sopMarkerUsed && skipMarkerIfEqual(0x91)) {
      // Skip also marker segment length and packet sequence ID
      skipBytes(4);
    }
    const packet = packetsIterator.nextPacket();
    if (!readBits(1)) {
      continue;
    }
    const layerNumber = packet.layerNumber;
    const queue = [];
    let codeblock;
    for (let i = 0, ii = packet.codeblocks.length; i < ii; i++) {
      codeblock = packet.codeblocks[i];
      let precinct = codeblock.precinct;
      const codeblockColumn = codeblock.cbx - precinct.cbxMin;
      const codeblockRow = codeblock.cby - precinct.cbyMin;
      let codeblockIncluded = false;
      let firstTimeInclusion = false;
      let valueReady;
      let zeroBitPlanesTree;
      if (codeblock.included !== undefined) {
        codeblockIncluded = !!readBits(1);
      } else {
        // reading inclusion tree
        precinct = codeblock.precinct;
        let inclusionTree;
        if (precinct.inclusionTree !== undefined) {
          inclusionTree = precinct.inclusionTree;
        } else {
          // building inclusion and zero bit-planes trees
          const width = precinct.cbxMax - precinct.cbxMin + 1;
          const height = precinct.cbyMax - precinct.cbyMin + 1;
          inclusionTree = new InclusionTree(width, height, layerNumber);
          zeroBitPlanesTree = new TagTree(width, height);
          precinct.inclusionTree = inclusionTree;
          precinct.zeroBitPlanesTree = zeroBitPlanesTree;
        }

        if (inclusionTree.reset(codeblockColumn, codeblockRow, layerNumber)) {
          while (true) {
            if (readBits(1)) {
              valueReady = !inclusionTree.nextLevel();
              if (valueReady) {
                codeblock.included = true;
                codeblockIncluded = firstTimeInclusion = true;
                break;
              }
            } else {
              inclusionTree.incrementValue(layerNumber);
              break;
            }
          }
        }
      }
      if (!codeblockIncluded) {
        continue;
      }
      if (firstTimeInclusion) {
        zeroBitPlanesTree = precinct.zeroBitPlanesTree;
        zeroBitPlanesTree.reset(codeblockColumn, codeblockRow);
        while (true) {
          if (readBits(1)) {
            valueReady = !zeroBitPlanesTree.nextLevel();
            if (valueReady) {
              break;
            }
          } else if (offset + position > data.length) {
            // Past the end of the data every bit reads 0, and this loop would wait for a 1 forever.
            return position;
          } else {
            zeroBitPlanesTree.incrementValue();
          }
        }
        codeblock.zeroBitPlanes = zeroBitPlanesTree.value;
      }
      const codingpasses = readCodingpasses();
      while (readBits(1)) {
        codeblock.Lblock++;
      }
      let codedDataLength;
      let segmentLengths = null;
      if (terminationOnEachCodingPass) {
        // B.10.7.2: a termination between included passes splits the contribution into one codeword segment per terminated pass.
        // Termination on every pass (and no bypass) makes each included pass its own one-pass segment,
        // whose length uses Lblock + floor(log2(1)) = Lblock bits. Lblock is incremented only once, before the segment lengths.
        segmentLengths = new Array(codingpasses);
        codedDataLength = 0;
        for (let s = 0; s < codingpasses; s++) {
          const segmentLength = readBits(codeblock.Lblock);
          segmentLengths[s] = segmentLength;
          codedDataLength += segmentLength;
        }
      } else {
        const codingpassesLog2 = log2(codingpasses);
        // rounding down log2
        const bits = (codingpasses < 1 << codingpassesLog2
          ? codingpassesLog2 - 1
          : codingpassesLog2) + codeblock.Lblock;
        codedDataLength = readBits(bits);
      }
      queue.push({
        codeblock,
        codingpasses,
        dataLength: codedDataLength,
        segmentLengths,
      });
    }
    alignToByte();
    if (ephMarkerUsed) {
      skipMarkerIfEqual(0x92);
    }
    while (queue.length > 0) {
      const packetItem = queue.shift();
      codeblock = packetItem.codeblock;
      if (codeblock.data === undefined) {
        codeblock.data = [];
      }
      codeblock.data.push({
        data,
        start: offset + position,
        end: offset + position + packetItem.dataLength,
        codingpasses: packetItem.codingpasses,
        segmentLengths: packetItem.segmentLengths,
      });
      position += packetItem.dataLength;
    }
  }
  return position;
}

function copyCoefficients(
  coefficients,
  levelWidth,
  levelHeight,
  subband,
  delta,
  mb,
  reversible,
  segmentationSymbolUsed,
  terminationOnEachCodingPass,
  resetContextProbabilities,
  verticallyCausalContext,
  xParity,
  yParity,
  rowsCoded,
  blockState,
) {
  const x0 = subband.tbx0;
  const y0 = subband.tby0;
  const width = subband.tbx1 - subband.tbx0;
  const codeblocks = subband.codeblocks;
  // Detail bands sit opposite the LL band's parity within the level array.
  const right = subband.type.charAt(0) === 'H' ? 1 - xParity : xParity;
  const rowParity = subband.type.charAt(1) === 'H' ? 1 - yParity : yParity;
  const bottom = rowParity * levelWidth;
  const rowBit = subband.type.charAt(0) === 'H' ? 1 : 2;

  for (let i = 0, ii = codeblocks.length; i < ii; ++i) {
    const codeblock = codeblocks[i];
    const blockWidth = codeblock.tbx1_ - codeblock.tbx0_;
    const blockHeight = codeblock.tby1_ - codeblock.tby0_;
    if (blockWidth === 0 || blockHeight === 0) {
      continue;
    }
    if (codeblock.data === undefined) {
      continue;
    }

    if (rowsCoded !== null) {
      for (let r = 4 + 2 * (codeblock.tby0_ - y0) + rowParity, rr = 4 + 2 * (codeblock.tby1_ - y0); r < rr; r += 2) {
        rowsCoded[r] |= rowBit;
      }
    }

    const bitModel = new BitModel(
      blockWidth,
      blockHeight,
      codeblock.subbandType,
      mb,
      verticallyCausalContext,
      blockState,
    );
    let currentCodingpassType = 2; // first bit plane starts from cleanup

    // collect data
    const data = codeblock.data;
    let totalLength = 0;
    let codingpasses = 0;
    for (let j = 0, jj = data.length; j < jj; j++) {
      const dataItem = data[j];
      totalLength += dataItem.end - dataItem.start;
      codingpasses += dataItem.codingpasses;
    }
    const encodedData = new Uint8Array(totalLength);
    let position = 0;
    for (let j = 0, jj = data.length; j < jj; j++) {
      const dataItem = data[j];
      const chunk = dataItem.data.subarray(dataItem.start, dataItem.end);
      encodedData.set(chunk, position);
      position += chunk.length;
    }

    // Without per-pass termination the whole contribution is one continuous MQ codeword.
    // With it (D.4.1, Table D.8) each pass is its own terminated segment,
    // so the decoder restarts per segment over its own byte range
    // and the ArithmeticDecoder synthesizes the trailing 0xFF.
    // Independently, when resetContextProbabilities is set the context states
    // return to their Table D.7 initial values at every coding-pass boundary.
    const segments = [];
    if (terminationOnEachCodingPass) {
      let segStart = 0;
      for (let j = 0, jj = data.length; j < jj; j++) {
        const lengths = data[j].segmentLengths;
        for (let s = 0; s < lengths.length; s++) {
          segments.push({ start: segStart, end: segStart + lengths[s] });
          segStart += lengths[s];
        }
      }
    } else if (codingpasses > 0) {
      segments.push({ start: 0, end: totalLength });
      for (let p = 1; p < codingpasses; p++) {
        segments.push(null);
      }
    }

    let pass = 0;
    for (let s = 0; s < segments.length; s++) {
      if (segments[s]) {
        bitModel.setDecoder(
          new ArithmeticDecoder(encodedData, segments[s].start, segments[s].end),
        );
      }
      if (resetContextProbabilities && pass > 0) {
        bitModel.reset();
      }
      switch (currentCodingpassType) {
        case 0:
          significancePass(bitModel);
          break;
        case 1:
          refinementPass(bitModel);
          break;
        case 2:
          cleanupPass(bitModel);
          if (segmentationSymbolUsed) {
            bitModel.checkSegmentationSymbol();
          }
          break;
      }
      currentCodingpassType = (currentCodingpassType + 1) % 3;
      pass++;
    }

    let offset = codeblock.tbx0_ - x0 + (codeblock.tby0_ - y0) * width;
    const flags = bitModel.flags;
    const magnitude = bitModel.coefficentsMagnitude;
    const stride = bitModel.stride;
    // The first bit-plane runs cleanup alone, so Math.ceil(pass / 3) counts completed cleanup passes and PROCESSED marks coefficients coded in an unfinished trailing plane.
    const planesBase = (codeblock.zeroBitPlanes & 0xff) + Math.ceil(pass / 3);
    const openPlane = pass % 3 !== 1 ? 1 : 0;
    const magnitudeCorrection = reversible ? 0 : 0.5;
    let n;
    const interleave = subband.type !== 'LL';
    for (let j = 0; j < blockHeight; j++) {
      const row = (offset / width) | 0; // row in the non-interleaved subband
      const levelOffset = 2 * row * (levelWidth - width) + right + bottom;
      position = (j + 1) * stride + 1;
      for (let k = 0; k < blockWidth; k++) {
        n = magnitude[position];
        if (n !== 0) {
          n = (n + magnitudeCorrection) * delta;
          const word = flags[position];
          if ((word & SIGN) !== 0) {
            n = -n;
          }
          const nb = (planesBase + ((word & PROCESSED) === 0 ? 0 : openPlane)) & 0xff;
          const pos = interleave ? levelOffset + (offset << 1) : offset;
          if (reversible && nb >= mb) {
            coefficients[pos] = n;
          } else {
            coefficients[pos] = n * (1 << (mb - nb));
          }
        }
        offset++;
        position++;
      }
      offset += width - blockWidth;
    }
  }
}

function transformTile(context, tile, c, reduceLevels = 0, hold = false) {
  const component = tile.components[c];
  const codingStyleParameters = component.codingStyleParameters;
  const quantizationParameters = component.quantizationParameters;
  const decompositionLevelsCount = codingStyleParameters.decompositionLevelsCount;
  const spqcds = quantizationParameters.SPqcds;
  const scalarExpounded = quantizationParameters.scalarExpounded;
  const guardBits = quantizationParameters.guardBits;
  const segmentationSymbolUsed = codingStyleParameters.segmentationSymbolUsed;
  const terminationOnEachCodingPass = codingStyleParameters.terminationOnEachCodingPass;
  const resetContextProbabilities = codingStyleParameters.resetContextProbabilities;
  const verticallyCausalContext = codingStyleParameters.verticallyCausalContext;
  const precision = context.components[c].precision;

  const reversible = codingStyleParameters.reversibleTransformation;
  const transform = reversible
    ? new ReversibleTransform()
    : new IrreversibleTransform();

  const subbandCoefficients = [];
  let b = 0;
  // Skip the finest resolution levels a downscaled draw discards,
  // so their coefficients are never entropy-decoded.
  const keptLevels = decompositionLevelsCount - Math.min(reduceLevels, decompositionLevelsCount);
  let detailCoded = false;
  for (let i = 1; i <= keptLevels && !detailCoded; i++) {
    detailCoded = component.resolutions[i].subbands.some((subband) => subband.codeblocks.some((codeblock) => codeblock.data !== undefined));
  }

  let wordCount = 0;
  let columnCount = 0;
  for (let i = 0; i <= keptLevels; i++) {
    const subbands = component.resolutions[i].subbands;
    for (let j = 0, jj = subbands.length; j < jj; j++) {
      const codeblocks = subbands[j].codeblocks;
      for (let k = 0, kk = codeblocks.length; k < kk; k++) {
        const codeblock = codeblocks[k];
        if (codeblock.data !== undefined) {
          const stride = codeblock.tbx1_ - codeblock.tbx0_ + 2;
          const paddedHeight = (codeblock.tby1_ - codeblock.tby0_ + 3) & ~3;
          wordCount = Math.max(wordCount, stride * (paddedHeight + 2));
          columnCount = Math.max(columnCount, stride * ((paddedHeight >> 2) + 2));
        }
      }
    }
  }
  let blockState = null;
  if (wordCount > 0) {
    blockState = {
      magnitudes: new Uint32Array(wordCount),
      flags: new Uint16Array(wordCount),
      columns: new Uint8Array(columnCount),
    };
  }

  for (let i = 0; i <= keptLevels; i++) {
    const resolution = component.resolutions[i];

    const width = resolution.trx1 - resolution.trx0;
    const height = resolution.try1 - resolution.try0;
    const coefficients = new Float32Array(width * height);
    // An odd resolution-level origin shifts the interleave/lifting layout.
    const xParity = resolution.trx0 & 1;
    const yParity = resolution.try0 & 1;
    // Per-row coded-detail flags at entry 4 + r, with four entries on each side for mirrored border rows.
    // Bit 1 marks coded horizontally high-pass samples (HL/HH) and bit 2 marks coded vertically high-pass low-pass samples (LH).
    const rowsCoded = i > 0 ? new Uint8Array(height + 8) : null;

    for (let j = 0, jj = resolution.subbands.length; j < jj; j++) {
      let mu;
      let epsilon;
      if (!scalarExpounded) {
        // formula E-5
        mu = spqcds[0].mu;
        epsilon = spqcds[0].epsilon + (i > 0 ? 1 - i : 0);
      } else {
        mu = spqcds[b].mu;
        epsilon = spqcds[b].epsilon;
        b++;
      }

      const subband = resolution.subbands[j];
      const gainLog2 = SubbandsGainLog2[subband.type];

      const delta = reversible
        ? 1
        : 2 ** (precision + gainLog2 - epsilon) * (1 + mu / 2048);
      const mb = guardBits + epsilon - 1;

      copyCoefficients(
        coefficients,
        width,
        height,
        subband,
        delta,
        mb,
        reversible,
        segmentationSymbolUsed,
        terminationOnEachCodingPass,
        resetContextProbabilities,
        verticallyCausalContext,
        xParity,
        yParity,
        rowsCoded,
        blockState,
      );
    }
    subbandCoefficients.push({
      width,
      height,
      items: coefficients,
      u0: resolution.trx0,
      v0: resolution.try0,
      rowsCoded,
    });

    // With constant LL coefficients and no coded detail, each 1D lifting pass produces one value at even indices and one at odd indices.
    // Probe both parities with a two-sample pass at each level and fill the tile directly only when they stay bitwise equal.
    if (i === 0 && keptLevels > 0 && !detailCoded) {
      let value = coefficients.length > 0 ? coefficients[0] : 0;
      let flat = true;
      for (let k = 1; k < coefficients.length && flat; k++) {
        flat = Object.is(coefficients[k], value);
      }
      if (flat) {
        const pair = new Float32Array(10);
        for (let level = 1; level <= keptLevels && flat; level++) {
          const low = component.resolutions[level - 1];
          const top = component.resolutions[level];
          if (low.trx1 === low.trx0 || low.try1 === low.try0) {
            value = 0;
          }
          for (const size of [top.trx1 - top.trx0, top.try1 - top.try0]) {
            if (size > 1 && flat) {
              pair.fill(0);
              pair[4] = value;
              transform.extend(pair, 4, 2);
              transform.filter(pair, 4, 2, 0);
              flat = Object.is(pair[4], pair[5]);
              value = pair[4];
            }
          }
        }
      }
      if (flat) {
        const top = component.resolutions[keptLevels];
        return {
          left: top.trx0,
          top: top.try0,
          width: top.trx1 - top.trx0,
          height: top.try1 - top.try0,
          items: new Float32Array((top.trx1 - top.trx0) * (top.try1 - top.try0)).fill(value),
          lifting: null,
        };
      }
    }
  }

  const result = transform.calculate(subbandCoefficients, hold);
  // Place the tile at the kept top level's origin, ceil(tcx0 / 2^discarded) per B-14; with nothing discarded that is exactly tcx0.
  const topResolution = component.resolutions[keptLevels];
  return {
    left: topResolution.trx0,
    top: topResolution.try0,
    width: result.width,
    height: result.height,
    items: result.items,
    // Null when !hold, and also when keptLevels === 0 or height === 1 ran no ring passes.
    lifting: transform.s <= transform.last ? transform : null,
  };
}

/**
 * Writes `count` pixels of three components through the inverse component transform, level shift, and clamp.
 * @param {Float32Array} y0items
 * @param {number} start0
 * @param {Float32Array} y1items
 * @param {number} start1
 * @param {Float32Array} y2items
 * @param {number} start2
 * @param {number} count
 * @param {Uint8ClampedArray} out
 * @param {number} pos
 * @param {number} skip - Bytes of extra components between pixels when `!rgba`.
 * @param {number} offset - Level shift.
 * @param {number} shift - Right shift to 8 bits.
 * @param {boolean} reversible
 * @param {boolean} rgba - Write alpha 255 as each pixel's fourth byte and ignore `skip`.
 */
function componentTransformSamples(y0items, start0, y1items, start1, y2items, start2, count, out, pos, skip, offset, shift, reversible, rgba) {
  if (rgba) {
    if (!reversible) {
      for (let j = 0; j < count; j++) {
        const y0 = y0items[start0 + j] + offset;
        const y1 = y1items[start1 + j];
        const y2 = y2items[start2 + j];
        out[pos++] = (y0 + 1.402 * y2) >> shift;
        out[pos++] = (y0 - 0.34413 * y1 - 0.71414 * y2) >> shift;
        out[pos++] = (y0 + 1.772 * y1) >> shift;
        out[pos++] = 255;
      }
    } else {
      for (let j = 0; j < count; j++) {
        const y0 = y0items[start0 + j] + offset;
        const y1 = y1items[start1 + j];
        const y2 = y2items[start2 + j];
        const g = y0 - ((y2 + y1) >> 2);
        out[pos++] = (g + y2) >> shift;
        out[pos++] = g >> shift;
        out[pos++] = (g + y1) >> shift;
        out[pos++] = 255;
      }
    }
  } else if (!reversible) {
    for (let j = 0; j < count; j++, pos += skip) {
      const y0 = y0items[start0 + j] + offset;
      const y1 = y1items[start1 + j];
      const y2 = y2items[start2 + j];
      out[pos++] = (y0 + 1.402 * y2) >> shift;
      out[pos++] = (y0 - 0.34413 * y1 - 0.71414 * y2) >> shift;
      out[pos++] = (y0 + 1.772 * y1) >> shift;
    }
  } else {
    for (let j = 0; j < count; j++, pos += skip) {
      const y0 = y0items[start0 + j] + offset;
      const y1 = y1items[start1 + j];
      const y2 = y2items[start2 + j];
      const g = y0 - ((y2 + y1) >> 2);
      out[pos++] = (g + y2) >> shift;
      out[pos++] = g >> shift;
      out[pos++] = (g + y1) >> shift;
    }
  }
}

/**
 * Writes `count` single-component samples through the level shift and clamp.
 * @param {Float32Array} items
 * @param {number} start
 * @param {number} count
 * @param {Uint8ClampedArray} out
 * @param {number} pos
 * @param {number} step - Byte stride between output samples.
 * @param {number} offset - Level shift.
 * @param {number} shift - Right shift to 8 bits, or negative for a left shift.
 * @param {boolean} rgba - Expand each sample into RGB plus alpha 255.
 */
function levelShiftSamples(items, start, count, out, pos, step, offset, shift, rgba) {
  if (rgba) {
    if (shift < 0) {
      for (let j = start, jj = start + count; j < jj; j++, pos += step) {
        const v = (items[j] + offset) << -shift;
        out[pos] = v;
        out[pos + 1] = v;
        out[pos + 2] = v;
        out[pos + 3] = 255;
      }
    } else {
      for (let j = start, jj = start + count; j < jj; j++, pos += step) {
        const v = (items[j] + offset) >> shift;
        out[pos] = v;
        out[pos + 1] = v;
        out[pos + 2] = v;
        out[pos + 3] = 255;
      }
    }
  } else if (shift < 0) {
    for (let j = start, jj = start + count; j < jj; j++, pos += step) {
      out[pos] = (items[j] + offset) << -shift;
    }
  } else {
    for (let j = start, jj = start + count; j < jj; j++, pos += step) {
      out[pos] = (items[j] + offset) >> shift;
    }
  }
}

function transformComponents(context, reduceLevels = 0, rgba = false) {
  const siz = context.SIZ;
  const components = context.components;
  const componentsCount = siz.Csiz;
  const pixelStride = rgba ? 4 : componentsCount;
  const resultImages = [];
  for (let i = 0, ii = context.tiles.length; i < ii; i++) {
    const tile = context.tiles[i];
    // Defer the final vertical pass so the loops below convert each finished row straight from the ring.
    // Under MCT one loop schedule advances all three components together, so they must share the top level's bounds and filter.
    let held = componentsCount;
    if (tile.codingStyleDefaultParameters.multipleComponentTransform) {
      const coding0 = tile.components[0].codingStyleParameters;
      const levels = coding0.decompositionLevelsCount;
      const top0 = tile.components[0].resolutions[levels - Math.min(reduceLevels, levels)];
      held = componentsCount >= 3 && components[0].precision >= 8 ? 3 : 0;
      for (let c = 1; c < held; c++) {
        const coding = tile.components[c].codingStyleParameters;
        const top = tile.components[c].resolutions[levels - Math.min(reduceLevels, levels)];
        if (coding.decompositionLevelsCount !== levels || coding.reversibleTransformation !== coding0.reversibleTransformation
          || top.trx0 !== top0.trx0 || top.trx1 !== top0.trx1 || top.try0 !== top0.try0 || top.try1 !== top0.try1) {
          held = 0;
        }
      }
    }
    const transformedTiles = [];
    for (let c = 0; c < componentsCount; c++) {
      transformedTiles[c] = transformTile(context, tile, c, reduceLevels, c < held);
    }
    const tile0 = transformedTiles[0];
    // An RGBA pixel's four bytes take the place of the first component's 4-byte sample, so the RGBA tile is written over that component's plane.
    // Every route below reads a pixel's sample, or loads its row into the lifting ring, before it writes the pixel.
    const out = rgba ? new Uint8ClampedArray(tile0.items.buffer) : new Uint8ClampedArray(tile0.items.length * componentsCount);
    const result = {
      left: tile0.left,
      top: tile0.top,
      width: tile0.width,
      height: tile0.height,
      items: out,
    };

    let shift;
    let offset;
    let pos = 0;
    let j;
    let jj;
    let y0;
    let y1;
    let y2;
    if (tile.codingStyleDefaultParameters.multipleComponentTransform) {
      const y0items = transformedTiles[0].items;
      const y1items = transformedTiles[1].items;
      const y2items = transformedTiles[2].items;

      // HACK: The multiple component transform formulas below assume that
      // all components have the same precision. With this in mind, we
      // compute shift and offset only once.
      shift = components[0].precision - 8;

      const component0 = tile.components[0];
      const alpha01 = pixelStride - 3;
      jj = y0items.length;
      if (shift < 0) {
        // precision < 8: left-shift to expand to 8-bit range
        const leftShift = -shift;
        const halfRange = 1 << (components[0].precision - 1);
        if (!component0.codingStyleParameters.reversibleTransformation) {
          for (j = 0; j < jj; j++, pos += alpha01) {
            y0 = y0items[j] + halfRange;
            y1 = y1items[j];
            y2 = y2items[j];
            out[pos++] = (y0 + 1.402 * y2) << leftShift;
            out[pos++] = (y0 - 0.34413 * y1 - 0.71414 * y2) << leftShift;
            out[pos++] = (y0 + 1.772 * y1) << leftShift;
          }
        } else {
          for (j = 0; j < jj; j++, pos += alpha01) {
            y0 = y0items[j] + halfRange;
            y1 = y1items[j];
            y2 = y2items[j];
            const g = y0 - ((y2 + y1) >> 2);
            out[pos++] = (g + y2) << leftShift;
            out[pos++] = g << leftShift;
            out[pos++] = (g + y1) << leftShift;
          }
        }
        for (let cExtra = 3; cExtra < componentsCount; cExtra++) {
          const ycItems = transformedTiles[cExtra].items;
          for (j = 0, pos = cExtra; j < jj; j++, pos += componentsCount) {
            out[pos] = (ycItems[j] + halfRange) << leftShift;
          }
        }
        if (rgba) {
          for (pos = 3; pos < out.length; pos += 4) out[pos] = 255;
        }
      } else {
        offset = (128 << shift) + 0.5;
        const reversible = component0.codingStyleParameters.reversibleTransformation;
        const lifting0 = transformedTiles[0].lifting;
        const lifting1 = transformedTiles[1].lifting;
        const lifting2 = transformedTiles[2].lifting;
        const lead = lifting0 || lifting1 || lifting2;
        if (lead) {
          // Each advance(false) finishes up to row s - edgeRows and increments s by 2, so row r is ready once s - 2 >= r + edgeRows.
          const width = tile0.width;
          for (let q = 0; q < lead.height; q++) {
            const r = q + lead.yParity;
            while (lead.s <= lead.last && lead.s - 2 < r + lead.edgeRows) {
              if (lifting0) lifting0.advance(false);
              if (lifting1) lifting1.advance(false);
              if (lifting2) lifting2.advance(false);
            }
            componentTransformSamples(
              lifting0 ? lifting0.rows[r & RING_MASK] : y0items,
              lifting0 ? RING_PADDING : q * width,
              lifting1 ? lifting1.rows[r & RING_MASK] : y1items,
              lifting1 ? RING_PADDING : q * width,
              lifting2 ? lifting2.rows[r & RING_MASK] : y2items,
              lifting2 ? RING_PADDING : q * width,
              width, out, q * width * pixelStride, alpha01, offset, shift, reversible, rgba,
            );
          }
        } else {
          componentTransformSamples(y0items, 0, y1items, 0, y2items, 0, jj, out, 0, alpha01, offset, shift, reversible, rgba);
        }
        for (let cExtra = 3; cExtra < componentsCount; cExtra++) {
          const ycItems = transformedTiles[cExtra].items;
          for (j = 0, pos = cExtra; j < jj; j++, pos += componentsCount) {
            out[pos] = (ycItems[j] + offset) >> shift;
          }
        }
      }
    } else {
      // no multi-component transform
      for (let c = 0; c < componentsCount; c++) {
        const items = transformedTiles[c].items;
        const lifting = transformedTiles[c].lifting;
        shift = components[c].precision - 8;
        offset = shift < 0 ? 1 << (components[c].precision - 1) : (128 << shift) + 0.5;
        if (lifting) {
          for (let q = 0; q < lifting.height; q++) {
            const r = q + lifting.yParity;
            while (lifting.s <= lifting.last && lifting.s - 2 < r + lifting.edgeRows) {
              lifting.advance(false);
            }
            levelShiftSamples(lifting.rows[r & RING_MASK], RING_PADDING, lifting.width, out, c + q * lifting.width * pixelStride, pixelStride, offset, shift, rgba && c === 0);
          }
        } else {
          levelShiftSamples(items, 0, items.length, out, c, pixelStride, offset, shift, rgba && c === 0);
        }
      }
    }
    resultImages.push(result);
  }
  return resultImages;
}

function initializeTile(context, tileIndex) {
  const siz = context.SIZ;
  const componentsCount = siz.Csiz;
  const tile = context.tiles[tileIndex];
  for (let c = 0; c < componentsCount; c++) {
    const component = tile.components[c];
    const qcdOrQcc = context.currentTile.QCC[c] !== undefined
      ? context.currentTile.QCC[c]
      : context.currentTile.QCD;
    component.quantizationParameters = qcdOrQcc;
    const codOrCoc = context.currentTile.COC[c] !== undefined
      ? context.currentTile.COC[c]
      : context.currentTile.COD;
    component.codingStyleParameters = codOrCoc;
  }
  tile.codingStyleDefaultParameters = context.currentTile.COD;
}

class TagTree {
  constructor(width, height) {
    const levelsLength = log2(Math.max(width, height)) + 1;
    this.levels = [];
    for (let i = 0; i < levelsLength; i++) {
      const level = {
        width,
        height,
        items: [],
      };
      this.levels.push(level);
      width = Math.ceil(width / 2);
      height = Math.ceil(height / 2);
    }
  }

  reset(i, j) {
    let currentLevel = 0;
    let value = 0;
    let level;
    while (currentLevel < this.levels.length) {
      level = this.levels[currentLevel];
      const index = i + j * level.width;
      if (level.items[index] !== undefined) {
        value = level.items[index];
        break;
      }
      level.index = index;
      i >>= 1;
      j >>= 1;
      currentLevel++;
    }
    currentLevel--;
    level = this.levels[currentLevel];
    level.items[level.index] = value;
    this.currentLevel = currentLevel;
    delete this.value;
  }

  incrementValue() {
    const level = this.levels[this.currentLevel];
    level.items[level.index]++;
  }

  nextLevel() {
    let currentLevel = this.currentLevel;
    let level = this.levels[currentLevel];
    const value = level.items[level.index];
    currentLevel--;
    if (currentLevel < 0) {
      this.value = value;
      return false;
    }

    this.currentLevel = currentLevel;
    level = this.levels[currentLevel];
    level.items[level.index] = value;
    return true;
  }
}

class InclusionTree {
  constructor(width, height, defaultValue) {
    const levelsLength = log2(Math.max(width, height)) + 1;
    this.levels = [];
    for (let i = 0; i < levelsLength; i++) {
      const items = new Uint8Array(width * height);
      for (let j = 0, jj = items.length; j < jj; j++) {
        items[j] = defaultValue;
      }

      const level = {
        width,
        height,
        items,
      };
      this.levels.push(level);

      width = Math.ceil(width / 2);
      height = Math.ceil(height / 2);
    }
  }

  reset(i, j, stopValue) {
    let currentLevel = 0;
    while (currentLevel < this.levels.length) {
      const level = this.levels[currentLevel];
      const index = i + j * level.width;
      level.index = index;
      const value = level.items[index];

      if (value === 0xff) {
        break;
      }

      if (value > stopValue) {
        this.currentLevel = currentLevel;
        // already know about this one, propagating the value to top levels
        this.propagateValues();
        return false;
      }

      i >>= 1;
      j >>= 1;
      currentLevel++;
    }
    this.currentLevel = currentLevel - 1;
    return true;
  }

  incrementValue(stopValue) {
    const level = this.levels[this.currentLevel];
    level.items[level.index] = stopValue + 1;
    this.propagateValues();
  }

  propagateValues() {
    let levelIndex = this.currentLevel;
    let level = this.levels[levelIndex];
    const currentValue = level.items[level.index];
    while (--levelIndex >= 0) {
      level = this.levels[levelIndex];
      level.items[level.index] = currentValue;
    }
  }

  nextLevel() {
    let currentLevel = this.currentLevel;
    let level = this.levels[currentLevel];
    const value = level.items[level.index];
    level.items[level.index] = 0xff;
    currentLevel--;
    if (currentLevel < 0) {
      return false;
    }

    this.currentLevel = currentLevel;
    level = this.levels[currentLevel];
    level.items[level.index] = value;
    return true;
  }
}

const UNIFORM_CONTEXT = 17;
const RUNLENGTH_CONTEXT = 18;
const LLAndLHContextsLabel = new Uint8Array([
  0, 5, 8, 0, 3, 7, 8, 0, 4, 7, 8, 0, 0, 0, 0, 0, 1, 6, 8, 0, 3, 7, 8, 0, 4,
  7, 8, 0, 0, 0, 0, 0, 2, 6, 8, 0, 3, 7, 8, 0, 4, 7, 8, 0, 0, 0, 0, 0, 2, 6,
  8, 0, 3, 7, 8, 0, 4, 7, 8, 0, 0, 0, 0, 0, 2, 6, 8, 0, 3, 7, 8, 0, 4, 7, 8,
]);
const HLContextLabel = new Uint8Array([
  0, 3, 4, 0, 5, 7, 7, 0, 8, 8, 8, 0, 0, 0, 0, 0, 1, 3, 4, 0, 6, 7, 7, 0, 8,
  8, 8, 0, 0, 0, 0, 0, 2, 3, 4, 0, 6, 7, 7, 0, 8, 8, 8, 0, 0, 0, 0, 0, 2, 3,
  4, 0, 6, 7, 7, 0, 8, 8, 8, 0, 0, 0, 0, 0, 2, 3, 4, 0, 6, 7, 7, 0, 8, 8, 8,
]);
const HHContextLabel = new Uint8Array([
  0, 1, 2, 0, 1, 2, 2, 0, 2, 2, 2, 0, 0, 0, 0, 0, 3, 4, 5, 0, 4, 5, 5, 0, 5,
  5, 5, 0, 0, 0, 0, 0, 6, 7, 7, 0, 7, 7, 7, 0, 7, 7, 7, 0, 0, 0, 0, 0, 8, 8,
  8, 0, 8, 8, 8, 0, 8, 8, 8, 0, 0, 0, 0, 0, 8, 8, 8, 0, 8, 8, 8, 0, 8, 8, 8,
]);

/** The flag-word bit of a negative coefficient. */
const SIGN = 1;
/** The flag-word bit of a coefficient whose magnitude is nonzero. */
const SIGNIFICANT = 2;
/** The flag-word bit of a coefficient coded in this bit-plane's significance pass or refined in its refinement pass, which its cleanup pass clears. */
const PROCESSED = 4;
/** The flag-word bit of a significant coefficient that is not yet refined. */
const FIRST_REFINE = 8;
/** The flag-word bit of a row below the block that fills its last stripe to four rows, which no pass codes. */
const PADDING = 16;
/**
 * The byte of a flag word that the context label tables index, in bits 8 to 15.
 * It counts the significant horizontal neighbors (0x01 each), vertical ones (0x04 each) and diagonal ones (0x10 each).
 */
const NEIGHBORS = 0xff00;
/** The bit of the neighbor-count byte that marks the coefficient itself significant, which is never cleared. */
const SELF_SIGNIFICANT = 0x8000;

/**
 * The sign-bit context of Table D.3 as (label << 1) | xorBit, where xorBit is the bit the decision is XORed with.
 * The index holds the SIGN and SIGNIFICANT bits of the left (bits 0 and 1), right (2 and 3), upper (4 and 5) and lower (6 and 7) neighbors' flag words.
 */
const SignContextLabel = new Uint8Array(256);
for (let i = 0; i < 256; i++) {
  const [left, right, up, down] = [i, i >> 2, i >> 4, i >> 6].map((bits) => ((bits & SIGNIFICANT) === 0 ? 0 : 1 - 2 * (bits & SIGN)));
  const contribution = 3 * Math.max(-1, Math.min(1, left + right)) + Math.max(-1, Math.min(1, up + down));
  SignContextLabel[i] = contribution >= 0 ? (9 + contribution) << 1 : ((9 - contribution) << 1) | 1;
}

class BitModel {
  constructor(width, height, subband, mb, verticallyCausalContext, blockState) {
    this.width = width;
    this.verticallyCausalContext = verticallyCausalContext;

    let contextLabelTable;
    if (subband === 'HH') {
      contextLabelTable = HHContextLabel;
    } else if (subband === 'HL') {
      contextLabelTable = HLContextLabel;
    } else {
      contextLabelTable = LLAndLHContextsLabel;
    }
    this.contextLabelTable = contextLabelTable;

    // One word per coefficient, with a border column on each side and a border row above and below that no pass codes, so reading or marking a neighbor needs no edge test.
    const stride = width + 2;
    const paddedHeight = (height + 3) & ~3;
    const wordCount = stride * (paddedHeight + 2);
    // One byte per column of each four-row stripe, on a grid with a border column on each side and a border stripe above and below.
    // It is set once a coefficient of that stripe column is significant or has a significant neighbor, and the significance pass skips the column until then.
    const columnCount = stride * ((paddedHeight >> 2) + 2);
    this.stride = stride;
    this.paddedHeight = paddedHeight;
    // A magnitude wraps at 8, 16 or 32 bits by Mb, which only a damaged block that codes more bit-planes than its Mb allows can reach.
    this.magnitudeMask = mb > 14 ? 0xffffffff : mb > 6 ? 0xffff : 0xff;
    this.flags = blockState.flags.fill(0, 0, wordCount);
    this.coefficentsMagnitude = blockState.magnitudes.fill(0, 0, wordCount);
    this.columns = blockState.columns.fill(0, 0, columnCount);
    this.flags.fill(PADDING, (height + 1) * stride, (paddedHeight + 1) * stride);

    this.reset();
  }

  setDecoder(decoder) {
    this.decoder = decoder;
  }

  reset() {
    this.contexts = new Int8Array(19);

    this.contexts[0] = (4 << 1) | 0;
    this.contexts[UNIFORM_CONTEXT] = (46 << 1) | 0;
    this.contexts[RUNLENGTH_CONTEXT] = (3 << 1) | 0;
  }

  checkSegmentationSymbol() {
    const decoder = this.decoder;
    const contexts = this.contexts;
    // Spec D.5 appends a 4-bit 0xA error-detection symbol in UNIFORM_CONTEXT to each cleanup pass, consumed here without validation to keep the stream aligned.
    decoder.readBit(contexts, UNIFORM_CONTEXT);
    decoder.readBit(contexts, UNIFORM_CONTEXT);
    decoder.readBit(contexts, UNIFORM_CONTEXT);
    decoder.readBit(contexts, UNIFORM_CONTEXT);
  }
}

/**
 * Marks the coefficient at `index` significant in its eight neighbors' flag words, and sets the byte of every stripe column that holds one of them.
 * The caller sets the coefficient's own word.
 * @param {BitModel} bitModel
 * @param {number} row - The coefficient's row in the block.
 * @param {number} index - Its index on the bordered grid.
 */
function markSignificant(bitModel, row, index) {
  const flags = bitModel.flags;
  const stride = bitModel.stride;
  let i;

  // D.7: in vertically causal mode, contexts in the stripe above ignore neighbors across the stripe boundary below.
  if (!(bitModel.verticallyCausalContext && (row & 3) === 0)) {
    i = index - stride;
    flags[i - 1] += 0x1000;
    flags[i + 1] += 0x1000;
    flags[i] += 0x0400;
  }

  i = index + stride;
  flags[i - 1] += 0x1000;
  flags[i + 1] += 0x1000;
  flags[i] += 0x0400;

  flags[index - 1] += 0x0100;
  flags[index + 1] += 0x0100;

  const columns = bitModel.columns;
  let c = ((row >> 2) + 1 - (row + 1)) * stride + index;
  columns[c - 1] = 1;
  columns[c] = 1;
  columns[c + 1] = 1;
  if ((row & 3) === 0 && !bitModel.verticallyCausalContext) {
    c -= stride;
    columns[c - 1] = 1;
    columns[c] = 1;
    columns[c + 1] = 1;
  } else if ((row & 3) === 3) {
    c += stride;
    columns[c - 1] = 1;
    columns[c] = 1;
    columns[c + 1] = 1;
  }
}

/**
 * The sign-bit context of the coefficient at `index` (Table D.3) as (label << 1) | xorBit, where the decoded bit XORed with xorBit is the sign.
 * @param {BitModel} bitModel
 * @param {number} row - The coefficient's row in the block.
 * @param {number} index - Its index on the bordered grid.
 * @returns {number}
 */
function signContext(bitModel, row, index) {
  const flags = bitModel.flags;
  const stride = bitModel.stride;
  const signBits = SIGN | SIGNIFICANT;
  const below = bitModel.verticallyCausalContext && (row & 3) === 3 ? 0 : flags[index + stride];
  return SignContextLabel[
    (flags[index - 1] & signBits)
    | ((flags[index + 1] & signBits) << 2)
    | ((flags[index - stride] & signBits) << 4)
    | ((below & signBits) << 6)
  ];
}

// Caching decoder registers in locals timed faster in cleanupPass and slower in significancePass and refinementPass.
const MQ_QE = QeTable.qe;
const MQ_NMPS = QeTable.nmps;
const MQ_NLPS = QeTable.nlps;
const MQ_SWITCH = QeTable.switchFlag;

function significancePass(bitModel) {
  const decoder = bitModel.decoder;
  const data = decoder.data;
  const dataEnd = decoder.dataEnd;
  let cx;
  let qe;
  let state;
  let mps;
  let bit;
  let shift;
  const width = bitModel.width;
  const stride = bitModel.stride;
  const paddedHeight = bitModel.paddedHeight;
  const flags = bitModel.flags;
  const coefficentsMagnitude = bitModel.coefficentsMagnitude;
  const contexts = bitModel.contexts;
  const labels = bitModel.contextLabelTable;
  const columns = bitModel.columns;

  for (let i0 = 0; i0 < paddedHeight; i0 += 4) {
    const stripeStart = (i0 + 1) * stride + 1;
    const columnStart = ((i0 >> 2) + 1) * stride + 1;
    for (let j = 0; j < width; j++) {
      if (columns[columnStart + j] === 0) {
        continue;
      }
      let index = stripeStart + j;
      for (let i1 = 0; i1 < 4; i1++, index += stride) {
        const word = flags[index];
        if ((word & (SIGNIFICANT | PADDING)) !== 0 || (word & NEIGHBORS) === 0) {
          continue;
        }

        const contextLabel = labels[word >> 8];
        cx = contexts[contextLabel];
        qe = MQ_QE[cx >> 1];
        decoder.a -= qe;
        if (decoder.chigh >= qe && (decoder.a & 0x8000) !== 0) {
          decoder.chigh -= qe;
          bit = cx & 1;
        } else {
          state = cx >> 1;
          mps = cx & 1;
          if (decoder.chigh < qe) {
            if (decoder.a < qe) {
              bit = mps;
              state = MQ_NMPS[state];
            } else {
              bit = mps ^ 1;
              if (MQ_SWITCH[state] === 1) mps = bit;
              state = MQ_NLPS[state];
            }
            decoder.a = qe;
          } else {
            decoder.chigh -= qe;
            if (decoder.a < qe) {
              bit = mps ^ 1;
              if (MQ_SWITCH[state] === 1) mps = bit;
              state = MQ_NLPS[state];
            } else {
              bit = mps;
              state = MQ_NMPS[state];
            }
          }
          contexts[contextLabel] = state << 1 | mps;
          shift = Math.clz32(decoder.a) - 16;
          decoder.a <<= shift;
          while (shift > decoder.ct) {
            decoder.chigh = ((decoder.chigh << decoder.ct) & 0xffff) | (decoder.clow >> (16 - decoder.ct));
            decoder.clow = (decoder.clow << decoder.ct) & 0xffff;
            shift -= decoder.ct;
            if (data[decoder.bp] === 0xff) {
              if (data[decoder.bp + 1] > 0x8f) {
                decoder.clow += 0xff00;
                decoder.ct = 8;
              } else {
                decoder.bp++;
                decoder.clow += data[decoder.bp] << 9;
                decoder.ct = 7;
              }
            } else {
              decoder.bp++;
              decoder.clow += decoder.bp < dataEnd ? data[decoder.bp] << 8 : 0xff00;
              decoder.ct = 8;
            }
            if (decoder.clow > 0xffff) {
              decoder.chigh += decoder.clow >> 16;
              decoder.clow &= 0xffff;
            }
          }
          decoder.chigh = ((decoder.chigh << shift) & 0xffff) | (decoder.clow >> (16 - shift));
          decoder.clow = (decoder.clow << shift) & 0xffff;
          decoder.ct -= shift;
        }
        if (bit === 1) {
          const i = i0 + i1;
          const signContextLabel = signContext(bitModel, i, index);
          const signLabel = signContextLabel >> 1;
          cx = contexts[signLabel];
          qe = MQ_QE[cx >> 1];
          decoder.a -= qe;
          if (decoder.chigh >= qe && (decoder.a & 0x8000) !== 0) {
            decoder.chigh -= qe;
            bit = cx & 1;
          } else {
            state = cx >> 1;
            mps = cx & 1;
            if (decoder.chigh < qe) {
              if (decoder.a < qe) {
                bit = mps;
                state = MQ_NMPS[state];
              } else {
                bit = mps ^ 1;
                if (MQ_SWITCH[state] === 1) mps = bit;
                state = MQ_NLPS[state];
              }
              decoder.a = qe;
            } else {
              decoder.chigh -= qe;
              if (decoder.a < qe) {
                bit = mps ^ 1;
                if (MQ_SWITCH[state] === 1) mps = bit;
                state = MQ_NLPS[state];
              } else {
                bit = mps;
                state = MQ_NMPS[state];
              }
            }
            contexts[signLabel] = state << 1 | mps;
            shift = Math.clz32(decoder.a) - 16;
            decoder.a <<= shift;
            while (shift > decoder.ct) {
              decoder.chigh = ((decoder.chigh << decoder.ct) & 0xffff) | (decoder.clow >> (16 - decoder.ct));
              decoder.clow = (decoder.clow << decoder.ct) & 0xffff;
              shift -= decoder.ct;
              if (data[decoder.bp] === 0xff) {
                if (data[decoder.bp + 1] > 0x8f) {
                  decoder.clow += 0xff00;
                  decoder.ct = 8;
                } else {
                  decoder.bp++;
                  decoder.clow += data[decoder.bp] << 9;
                  decoder.ct = 7;
                }
              } else {
                decoder.bp++;
                decoder.clow += decoder.bp < dataEnd ? data[decoder.bp] << 8 : 0xff00;
                decoder.ct = 8;
              }
              if (decoder.clow > 0xffff) {
                decoder.chigh += decoder.clow >> 16;
                decoder.clow &= 0xffff;
              }
            }
            decoder.chigh = ((decoder.chigh << shift) & 0xffff) | (decoder.clow >> (16 - shift));
            decoder.clow = (decoder.clow << shift) & 0xffff;
            decoder.ct -= shift;
          }
          coefficentsMagnitude[index] = 1;
          markSignificant(bitModel, i, index);
          flags[index] = (word & ~SIGN) | (bit ^ (signContextLabel & 1)) | SIGNIFICANT | FIRST_REFINE | PROCESSED
            | SELF_SIGNIFICANT;
        } else {
          flags[index] = word | PROCESSED;
        }
      }
    }
  }
}

function refinementPass(bitModel) {
  const decoder = bitModel.decoder;
  const data = decoder.data;
  const dataEnd = decoder.dataEnd;
  let cx;
  let qe;
  let state;
  let mps;
  let bit;
  let shift;
  const width = bitModel.width;
  const stride = bitModel.stride;
  const paddedHeight = bitModel.paddedHeight;
  const flags = bitModel.flags;
  const coefficentsMagnitude = bitModel.coefficentsMagnitude;
  const magnitudeMask = bitModel.magnitudeMask;
  const contexts = bitModel.contexts;

  for (let i0 = 0; i0 < paddedHeight; i0 += 4) {
    const stripeStart = (i0 + 1) * stride + 1;
    for (let j = 0; j < width; j++) {
      let index = stripeStart + j;
      for (let i1 = 0; i1 < 4; i1++, index += stride) {
        let word = flags[index];
        if ((word & (SIGNIFICANT | PROCESSED)) !== SIGNIFICANT) {
          continue;
        }

        // Table D.4
        let contextLabel = 16;
        if ((word & FIRST_REFINE) !== 0) {
          contextLabel = (word & (NEIGHBORS ^ SELF_SIGNIFICANT)) === 0 ? 15 : 14;
        }
        cx = contexts[contextLabel];
        qe = MQ_QE[cx >> 1];
        decoder.a -= qe;
        if (decoder.chigh >= qe && (decoder.a & 0x8000) !== 0) {
          decoder.chigh -= qe;
          bit = cx & 1;
        } else {
          state = cx >> 1;
          mps = cx & 1;
          if (decoder.chigh < qe) {
            if (decoder.a < qe) {
              bit = mps;
              state = MQ_NMPS[state];
            } else {
              bit = mps ^ 1;
              if (MQ_SWITCH[state] === 1) mps = bit;
              state = MQ_NLPS[state];
            }
            decoder.a = qe;
          } else {
            decoder.chigh -= qe;
            if (decoder.a < qe) {
              bit = mps ^ 1;
              if (MQ_SWITCH[state] === 1) mps = bit;
              state = MQ_NLPS[state];
            } else {
              bit = mps;
              state = MQ_NMPS[state];
            }
          }
          contexts[contextLabel] = state << 1 | mps;
          shift = Math.clz32(decoder.a) - 16;
          decoder.a <<= shift;
          while (shift > decoder.ct) {
            decoder.chigh = ((decoder.chigh << decoder.ct) & 0xffff) | (decoder.clow >> (16 - decoder.ct));
            decoder.clow = (decoder.clow << decoder.ct) & 0xffff;
            shift -= decoder.ct;
            if (data[decoder.bp] === 0xff) {
              if (data[decoder.bp + 1] > 0x8f) {
                decoder.clow += 0xff00;
                decoder.ct = 8;
              } else {
                decoder.bp++;
                decoder.clow += data[decoder.bp] << 9;
                decoder.ct = 7;
              }
            } else {
              decoder.bp++;
              decoder.clow += decoder.bp < dataEnd ? data[decoder.bp] << 8 : 0xff00;
              decoder.ct = 8;
            }
            if (decoder.clow > 0xffff) {
              decoder.chigh += decoder.clow >> 16;
              decoder.clow &= 0xffff;
            }
          }
          decoder.chigh = ((decoder.chigh << shift) & 0xffff) | (decoder.clow >> (16 - shift));
          decoder.clow = (decoder.clow << shift) & 0xffff;
          decoder.ct -= shift;
        }
        const magnitude = ((coefficentsMagnitude[index] << 1) | bit) & magnitudeMask;
        coefficentsMagnitude[index] = magnitude;
        word = (word & ~FIRST_REFINE) | PROCESSED;
        // A magnitude that overflows to 0 makes the coefficient insignificant again, which only a damaged block can reach.
        if (magnitude === 0) {
          word ^= SIGNIFICANT;
        }
        flags[index] = word;
      }
    }
  }
}

function cleanupPass(bitModel) {
  const decoder = bitModel.decoder;
  const data = decoder.data;
  const dataEnd = decoder.dataEnd;
  let a = decoder.a;
  let chigh = decoder.chigh;
  let clow = decoder.clow;
  let ct = decoder.ct;
  let bp = decoder.bp;
  let cx;
  let qe;
  let state;
  let mps;
  let bit;
  let shift;
  const width = bitModel.width;
  const stride = bitModel.stride;
  const paddedHeight = bitModel.paddedHeight;
  const flags = bitModel.flags;
  const coefficentsMagnitude = bitModel.coefficentsMagnitude;
  const contexts = bitModel.contexts;
  const labels = bitModel.contextLabelTable;
  const oneRowDown = stride;
  const twoRowsDown = stride * 2;
  const threeRowsDown = stride * 3;
  // A PADDING row keeps a short last stripe off the run-length path, which needs four coefficients in the column.
  const runBlockers = NEIGHBORS | PROCESSED | FIRST_REFINE | PADDING;
  for (let i0 = 0; i0 < paddedHeight; i0 += 4) {
    const stripeStart = (i0 + 1) * stride + 1;
    for (let j = 0; j < width; j++) {
      const index0 = stripeStart + j;
      let i1 = 0;
      let index = index0;
      if (
        ((flags[index0] | flags[index0 + oneRowDown] | flags[index0 + twoRowsDown] | flags[index0 + threeRowsDown])
          & runBlockers) === 0
      ) {
        cx = contexts[RUNLENGTH_CONTEXT];
        qe = MQ_QE[cx >> 1];
        a -= qe;
        if (chigh >= qe && (a & 0x8000) !== 0) {
          chigh -= qe;
          bit = cx & 1;
        } else {
          state = cx >> 1;
          mps = cx & 1;
          if (chigh < qe) {
            if (a < qe) {
              bit = mps;
              state = MQ_NMPS[state];
            } else {
              bit = mps ^ 1;
              if (MQ_SWITCH[state] === 1) mps = bit;
              state = MQ_NLPS[state];
            }
            a = qe;
          } else {
            chigh -= qe;
            if (a < qe) {
              bit = mps ^ 1;
              if (MQ_SWITCH[state] === 1) mps = bit;
              state = MQ_NLPS[state];
            } else {
              bit = mps;
              state = MQ_NMPS[state];
            }
          }
          contexts[RUNLENGTH_CONTEXT] = state << 1 | mps;
          shift = Math.clz32(a) - 16;
          a <<= shift;
          while (shift > ct) {
            chigh = ((chigh << ct) & 0xffff) | (clow >> (16 - ct));
            clow = (clow << ct) & 0xffff;
            shift -= ct;
            if (data[bp] === 0xff) {
              if (data[bp + 1] > 0x8f) {
                clow += 0xff00;
                ct = 8;
              } else {
                bp++;
                clow += data[bp] << 9;
                ct = 7;
              }
            } else {
              bp++;
              clow += bp < dataEnd ? data[bp] << 8 : 0xff00;
              ct = 8;
            }
            if (clow > 0xffff) {
              chigh += clow >> 16;
              clow &= 0xffff;
            }
          }
          chigh = ((chigh << shift) & 0xffff) | (clow >> (16 - shift));
          clow = (clow << shift) & 0xffff;
          ct -= shift;
        }
        if (bit === 0) {
          continue;
        }
        for (let u = 0; u < 2; u++) {
          cx = contexts[UNIFORM_CONTEXT];
          qe = MQ_QE[cx >> 1];
          a -= qe;
          if (chigh >= qe && (a & 0x8000) !== 0) {
            chigh -= qe;
            bit = cx & 1;
          } else {
            state = cx >> 1;
            mps = cx & 1;
            if (chigh < qe) {
              if (a < qe) {
                bit = mps;
                state = MQ_NMPS[state];
              } else {
                bit = mps ^ 1;
                if (MQ_SWITCH[state] === 1) mps = bit;
                state = MQ_NLPS[state];
              }
              a = qe;
            } else {
              chigh -= qe;
              if (a < qe) {
                bit = mps ^ 1;
                if (MQ_SWITCH[state] === 1) mps = bit;
                state = MQ_NLPS[state];
              } else {
                bit = mps;
                state = MQ_NMPS[state];
              }
            }
            contexts[UNIFORM_CONTEXT] = state << 1 | mps;
            shift = Math.clz32(a) - 16;
            a <<= shift;
            while (shift > ct) {
              chigh = ((chigh << ct) & 0xffff) | (clow >> (16 - ct));
              clow = (clow << ct) & 0xffff;
              shift -= ct;
              if (data[bp] === 0xff) {
                if (data[bp + 1] > 0x8f) {
                  clow += 0xff00;
                  ct = 8;
                } else {
                  bp++;
                  clow += data[bp] << 9;
                  ct = 7;
                }
              } else {
                bp++;
                clow += bp < dataEnd ? data[bp] << 8 : 0xff00;
                ct = 8;
              }
              if (clow > 0xffff) {
                chigh += clow >> 16;
                clow &= 0xffff;
              }
            }
            chigh = ((chigh << shift) & 0xffff) | (clow >> (16 - shift));
            clow = (clow << shift) & 0xffff;
            ct -= shift;
          }
          i1 = (i1 << 1) | bit;
        }
        index += i1 * stride;

        const word = flags[index];
        const signContextLabel = signContext(bitModel, i0 + i1, index);
        const signLabel = signContextLabel >> 1;
        cx = contexts[signLabel];
        qe = MQ_QE[cx >> 1];
        a -= qe;
        if (chigh >= qe && (a & 0x8000) !== 0) {
          chigh -= qe;
          bit = cx & 1;
        } else {
          state = cx >> 1;
          mps = cx & 1;
          if (chigh < qe) {
            if (a < qe) {
              bit = mps;
              state = MQ_NMPS[state];
            } else {
              bit = mps ^ 1;
              if (MQ_SWITCH[state] === 1) mps = bit;
              state = MQ_NLPS[state];
            }
            a = qe;
          } else {
            chigh -= qe;
            if (a < qe) {
              bit = mps ^ 1;
              if (MQ_SWITCH[state] === 1) mps = bit;
              state = MQ_NLPS[state];
            } else {
              bit = mps;
              state = MQ_NMPS[state];
            }
          }
          contexts[signLabel] = state << 1 | mps;
          shift = Math.clz32(a) - 16;
          a <<= shift;
          while (shift > ct) {
            chigh = ((chigh << ct) & 0xffff) | (clow >> (16 - ct));
            clow = (clow << ct) & 0xffff;
            shift -= ct;
            if (data[bp] === 0xff) {
              if (data[bp + 1] > 0x8f) {
                clow += 0xff00;
                ct = 8;
              } else {
                bp++;
                clow += data[bp] << 9;
                ct = 7;
              }
            } else {
              bp++;
              clow += bp < dataEnd ? data[bp] << 8 : 0xff00;
              ct = 8;
            }
            if (clow > 0xffff) {
              chigh += clow >> 16;
              clow &= 0xffff;
            }
          }
          chigh = ((chigh << shift) & 0xffff) | (clow >> (16 - shift));
          clow = (clow << shift) & 0xffff;
          ct -= shift;
        }
        coefficentsMagnitude[index] = 1;
        markSignificant(bitModel, i0 + i1, index);
        flags[index] = (word & ~SIGN) | (bit ^ (signContextLabel & 1)) | SIGNIFICANT | FIRST_REFINE | SELF_SIGNIFICANT;

        i1++;
        index += stride;
      }
      for (; i1 < 4; i1++, index += stride) {
        const word = flags[index];
        if ((word & (SIGNIFICANT | PROCESSED | PADDING)) !== 0) {
          flags[index] = word & ~PROCESSED;
          continue;
        }

        const contextLabel = labels[word >> 8];
        cx = contexts[contextLabel];
        qe = MQ_QE[cx >> 1];
        a -= qe;
        if (chigh >= qe && (a & 0x8000) !== 0) {
          chigh -= qe;
          bit = cx & 1;
        } else {
          state = cx >> 1;
          mps = cx & 1;
          if (chigh < qe) {
            if (a < qe) {
              bit = mps;
              state = MQ_NMPS[state];
            } else {
              bit = mps ^ 1;
              if (MQ_SWITCH[state] === 1) mps = bit;
              state = MQ_NLPS[state];
            }
            a = qe;
          } else {
            chigh -= qe;
            if (a < qe) {
              bit = mps ^ 1;
              if (MQ_SWITCH[state] === 1) mps = bit;
              state = MQ_NLPS[state];
            } else {
              bit = mps;
              state = MQ_NMPS[state];
            }
          }
          contexts[contextLabel] = state << 1 | mps;
          shift = Math.clz32(a) - 16;
          a <<= shift;
          while (shift > ct) {
            chigh = ((chigh << ct) & 0xffff) | (clow >> (16 - ct));
            clow = (clow << ct) & 0xffff;
            shift -= ct;
            if (data[bp] === 0xff) {
              if (data[bp + 1] > 0x8f) {
                clow += 0xff00;
                ct = 8;
              } else {
                bp++;
                clow += data[bp] << 9;
                ct = 7;
              }
            } else {
              bp++;
              clow += bp < dataEnd ? data[bp] << 8 : 0xff00;
              ct = 8;
            }
            if (clow > 0xffff) {
              chigh += clow >> 16;
              clow &= 0xffff;
            }
          }
          chigh = ((chigh << shift) & 0xffff) | (clow >> (16 - shift));
          clow = (clow << shift) & 0xffff;
          ct -= shift;
        }
        if (bit === 1) {
          const signContextLabel = signContext(bitModel, i0 + i1, index);
          const signLabel = signContextLabel >> 1;
          cx = contexts[signLabel];
          qe = MQ_QE[cx >> 1];
          a -= qe;
          if (chigh >= qe && (a & 0x8000) !== 0) {
            chigh -= qe;
            bit = cx & 1;
          } else {
            state = cx >> 1;
            mps = cx & 1;
            if (chigh < qe) {
              if (a < qe) {
                bit = mps;
                state = MQ_NMPS[state];
              } else {
                bit = mps ^ 1;
                if (MQ_SWITCH[state] === 1) mps = bit;
                state = MQ_NLPS[state];
              }
              a = qe;
            } else {
              chigh -= qe;
              if (a < qe) {
                bit = mps ^ 1;
                if (MQ_SWITCH[state] === 1) mps = bit;
                state = MQ_NLPS[state];
              } else {
                bit = mps;
                state = MQ_NMPS[state];
              }
            }
            contexts[signLabel] = state << 1 | mps;
            shift = Math.clz32(a) - 16;
            a <<= shift;
            while (shift > ct) {
              chigh = ((chigh << ct) & 0xffff) | (clow >> (16 - ct));
              clow = (clow << ct) & 0xffff;
              shift -= ct;
              if (data[bp] === 0xff) {
                if (data[bp + 1] > 0x8f) {
                  clow += 0xff00;
                  ct = 8;
                } else {
                  bp++;
                  clow += data[bp] << 9;
                  ct = 7;
                }
              } else {
                bp++;
                clow += bp < dataEnd ? data[bp] << 8 : 0xff00;
                ct = 8;
              }
              if (clow > 0xffff) {
                chigh += clow >> 16;
                clow &= 0xffff;
              }
            }
            chigh = ((chigh << shift) & 0xffff) | (clow >> (16 - shift));
            clow = (clow << shift) & 0xffff;
            ct -= shift;
          }
          coefficentsMagnitude[index] = 1;
          markSignificant(bitModel, i0 + i1, index);
          flags[index] = (word & ~SIGN) | (bit ^ (signContextLabel & 1)) | SIGNIFICANT | FIRST_REFINE | SELF_SIGNIFICANT;
        }
      }
    }
  }
  decoder.a = a;
  decoder.chigh = chigh;
  decoder.clow = clow;
  decoder.ct = ct;
  decoder.bp = bp;
}

/** Index mask for the transform's 16-row ring buffer. */
const RING_MASK = 15;
/** Mirrored-border sample count on each side of a ring row. */
const RING_PADDING = 4;

class Transform {
  constructor() {
    /** The 16 padded row buffers of the lifting ring. */
    this.rows = null;
    /** The samples of the level that `iterate` set up. */
    this.items = null;
    this.width = 0;
    this.height = 0;
    this.xParity = 0;
    this.yParity = 0;
    /** Odd parity-shifted row index of the next vertical lifting step (even indices hold low-pass rows). */
    this.s = 0;
    /** Final odd row index for the current level's vertical lifting steps. */
    this.last = -1;
    /** Highest parity-shifted row index reached by the ring loader. */
    this.loaded = 0;
    /** Source level row mirrored into each of the four border rows above and four below. */
    this.mirror = new Int32Array(8);
    /** Per-row coded-detail flags for the current level, with border rows mirrored into the four entries on each side. */
    this.coded = null;
    /** Whether the previous odd row (s - 2) is all zero. */
    this.zeroAbove = false;
  }

  /**
   * Runs the inverse wavelet transform over the levels of a tile-component.
   * @param {Array<Object>} subbands
   * @param {boolean} hold - Leave the final level's vertical steps to the caller via `advance`.
   */
  calculate(subbands, hold) {
    let ll = subbands[0];
    const ii = subbands.length;
    if (ii > 1) {
      this.rows = [];
      for (let i = 0; i <= RING_MASK; i++) {
        this.rows.push(new Float32Array(subbands[ii - 1].width + 2 * RING_PADDING));
      }
    }
    for (let i = 1; i < ii; i++) {
      ll = this.iterate(ll, subbands[i], hold && i === ii - 1);
    }
    return ll;
  }

  extend(buffer, offset, size) {
    let i1 = offset - 1;
    let j1 = offset + 1;
    let i2 = offset + size - 2;
    let j2 = offset + size;
    buffer[i1--] = buffer[j1++];
    buffer[j2++] = buffer[i2--];
    buffer[i1--] = buffer[j1++];
    buffer[j2++] = buffer[i2--];
    buffer[i1--] = buffer[j1++];
    buffer[j2++] = buffer[i2--];
    buffer[i1] = buffer[j1];
    buffer[j2] = buffer[i2];
  }

  iterate(ll, hl_lh_hh, hold) {
    const llWidth = ll.width;
    const llHeight = ll.height;
    let llItems = ll.items;
    const width = hl_lh_hh.width;
    const height = hl_lh_hh.height;
    const items = hl_lh_hh.items;
    // LL-band offset within a row/column: 0 for an even origin, 1 for an odd one.
    const xParity = hl_lh_hh.u0 & 1;
    const yParity = hl_lh_hh.v0 & 1;
    let i;
    let j;
    let k;
    let l;
    let u;
    let v;

    for (k = 0, i = 0; i < llHeight; i++) {
      l = (2 * i + yParity) * width + xParity;
      for (j = 0; j < llWidth; j++, k++, l += 2) {
        items[l] = llItems[k];
      }
    }
    // The LL band is not needed anymore.
    llItems = ll.items = null;

    const bufferPadding = 4;

    if (width === 1) {
      // 1D_SR length-one case (T.800 F.3.6).
      if (xParity !== 0) {
        for (v = 0, k = 0; v < height; v++, k += width) {
          items[k] *= 0.5;
        }
      }
    } else if (height === 1) {
      const rowBuffer = new Float32Array(width + 2 * bufferPadding);
      rowBuffer.set(items.subarray(0, width), bufferPadding);
      this.extend(rowBuffer, bufferPadding, width);
      this.filter(rowBuffer, bufferPadding, width, xParity);
      items.set(rowBuffer.subarray(bufferPadding, bufferPadding + width), 0);
    }

    if (height === 1) {
      // 1D_SR length-one case (T.800 F.3.6).
      if (yParity !== 0) {
        for (u = 0; u < width; u++) {
          items[u] *= 0.5;
        }
      }
    } else {
      // Parity-shifted row s maps to row s - yParity of items, and m matches filter's odd-sample span down a column of this height.
      const m = (height - ((yParity + height) & 1) + yParity) >> 1;
      this.items = items;
      this.width = width;
      this.height = height;
      this.xParity = xParity;
      this.yParity = yParity;
      this.s = -this.edgeRows;
      this.last = 2 * m + this.edgeRows;
      const coded = hl_lh_hh.rowsCoded;
      this.coded = coded;
      this.zeroAbove = false;
      for (k = 0; k < 8; k++) {
        l = ((k < 4 ? k - 4 : height + k - 4) % (2 * height - 2) + 2 * height - 2) % (2 * height - 2);
        this.mirror[k] = l < height ? l : 2 * height - 2 - l;
        coded[k < 4 ? k : height + k] = coded[4 + this.mirror[k]];
      }
      this.loaded = yParity - 1;
      while (!hold && this.s <= this.last) {
        this.advance(true);
      }
    }

    return {
      width,
      height,
      items,
    };
  }

  /**
   * Advances vertical lifting by one odd row s, finishing rows s - edgeRows - 1 and s - edgeRows in the ring.
   * @param {boolean} writeBack - Copy the finished rows back into `this.items`.
   */
  advance(writeBack) {
    const s = this.s;
    const rows = this.rows;
    const items = this.items;
    const width = this.width;
    const height = this.height;
    const yParity = this.yParity;
    const edge = this.edgeRows;
    const coded = this.coded;
    // Load up to row s, plus rows up to 2 * yParity + edge on the first call so top-border mirror slots are populated.
    const need = Math.min(yParity + height - 1, Math.max(s, 2 * yParity + edge));
    while (this.loaded < need) {
      this.loaded++;
      const l = this.loaded - yParity;
      const flags = coded[4 + l];
      // An uncoded odd row stays all zero after horizontal lifting, so skip loading its stale ring slot.
      if ((this.loaded & 1) !== 0 && flags === 0) {
        continue;
      }
      const row = rows[this.loaded & RING_MASK];
      row.set(items.subarray(l * width, l * width + width), RING_PADDING);
      if (width > 1) {
        this.extend(row, RING_PADDING, width);
        if ((flags & 1) !== 0) {
          this.filterFused(row, RING_PADDING, width, this.xParity);
        } else {
          this.filterZeroDetail(row, RING_PADDING, width, this.xParity);
        }
      }
      for (let k = 0; k < 4 && l < 5; k++) {
        if (this.mirror[k] === l && k - 4 + yParity >= -edge) {
          rows[(k - 4 + yParity) & RING_MASK].set(row.subarray(RING_PADDING, RING_PADDING + width), RING_PADDING);
        }
      }
    }
    // Bottom-border mirror slots must copy rows s - 1 and s after horizontal lifting and before vertical steps modify them in place.
    // Mirroring writes up to 8 rows ahead while finished rows sit up to 4 rows behind, which fits without collision in the 16-row ring.
    for (let r = s - 1; r <= s; r++) {
      const l = r - yParity;
      for (let k = 4; k < 8 && l > height - 6 && l < height; k++) {
        if (this.mirror[k] === l && height + k - 4 + yParity <= this.last && ((r & 1) === 0 || coded[4 + l] !== 0)) {
          rows[(height + k - 4 + yParity) & RING_MASK].set(rows[r & RING_MASK].subarray(RING_PADDING, RING_PADDING + width), RING_PADDING);
        }
      }
    }
    // Odd-row reads are skipped only when both s and s - 2 are uncoded, and a prior both-zero pair left s - 2 stale too.
    const zero = coded[4 + s - yParity] === 0;
    const zeroAbove = this.zeroAbove;
    this.zeroAbove = zero;
    if (zero !== zeroAbove) {
      rows[(zero ? s : s - 2) & RING_MASK].fill(0);
    }
    if (s >= edge + 2) {
      this.liftRowsFused(rows, s, RING_PADDING + width, zero && zeroAbove);
    } else {
      this.liftRows(rows, s, RING_PADDING + width, zero, zeroAbove);
    }
    if (writeBack) {
      for (let r = s - edge - 1; r <= s - edge; r++) {
        const l = r - yParity;
        if (l >= 0 && l < height) {
          items.set(rows[r & RING_MASK].subarray(RING_PADDING, RING_PADDING + width), l * width);
        }
      }
    }
    this.s = s + 2;
  }
}

/**
 * Runs the opening vertical irreversible lifting steps at odd row s (s < 5), where `filter` has not yet started every step.
 * @param {Array<Float32Array>} rows
 * @param {number} s
 * @param {number} end - Index past the row's last sample.
 * @param {boolean} zero - Whether row s is uncoded (all zero).
 * @param {boolean} zeroAbove - Whether row s - 2 is uncoded (all zero).
 */
function liftRowsIrreversible(rows, s, end, zero, zeroAbove) {
  const beta = -0.052980118572961;
  const gamma = 0.882911075530934;
  const delta = 0.443506852043971;
  const K = 1.230174104914001;
  const K_ = 1 / K;
  let i;
  let up;
  let x = rows[s & RING_MASK];
  let down;

  // step 2
  if (!zero) {
    for (i = RING_PADDING; i < end; i++) {
      x[i] *= K_;
    }
  }

  // step 1 & 3
  if (s >= -1) {
    up = rows[(s - 2) & RING_MASK];
    down = x;
    x = rows[(s - 1) & RING_MASK];
    // The two subtractions keep `filter`'s order, which alternates down the column, so that each sample rounds as it does there.
    if (zero && zeroAbove) {
      for (i = RING_PADDING; i < end; i++) {
        x[i] *= K;
      }
    } else if (((s + 1) & 3) === 0) {
      for (i = RING_PADDING; i < end; i++) {
        x[i] = K * x[i] - delta * up[i] - delta * down[i];
      }
    } else {
      for (i = RING_PADDING; i < end; i++) {
        x[i] = K * x[i] - delta * down[i] - delta * up[i];
      }
    }
  }

  // step 4
  if (s >= 1) {
    up = rows[(s - 3) & RING_MASK];
    x = rows[(s - 2) & RING_MASK];
    down = rows[(s - 1) & RING_MASK];
    if (zeroAbove) {
      for (i = RING_PADDING; i < end; i++) {
        x[i] = 0 - (gamma * up[i] + gamma * down[i]);
      }
    } else {
      for (i = RING_PADDING; i < end; i++) {
        x[i] -= gamma * up[i] + gamma * down[i];
      }
    }
  }

  // step 5
  if (s >= 3) {
    up = rows[(s - 4) & RING_MASK];
    x = rows[(s - 3) & RING_MASK];
    down = rows[(s - 2) & RING_MASK];
    for (i = RING_PADDING; i < end; i++) {
      x[i] -= beta * up[i] + beta * down[i];
    }
  }
}

/**
 * Runs all vertical irreversible lifting steps in a single column pass at odd row s (s >= 5).
 * @param {Array<Float32Array>} rows
 * @param {number} s
 * @param {number} end - Index past the row's last sample.
 * @param {boolean} zero - Whether rows s and s - 2 are both uncoded (all zero).
 */
function liftRowsFusedIrreversible(rows, s, end, zero) {
  const alpha = -1.586134342059924;
  const beta = -0.052980118572961;
  const gamma = 0.882911075530934;
  const delta = 0.443506852043971;
  const K = 1.230174104914001;
  const K_ = 1 / K;
  // A value a later step reads stays in a local, rounded to single precision as the store to its row would round it.
  // The two full loops below differ in the order of step 1 & 3's subtractions, which alternates down the column as it does in `filter`.
  const fround = Math.fround;
  const r0 = rows[s & RING_MASK];
  const r1 = rows[(s - 1) & RING_MASK];
  const r2 = rows[(s - 2) & RING_MASK];
  const r3 = rows[(s - 3) & RING_MASK];
  const r4 = rows[(s - 4) & RING_MASK];
  const r5 = rows[(s - 5) & RING_MASK];
  if (zero) {
    for (let i = RING_PADDING; i < end; i++) {
      const x3 = r3[i];
      const x4 = r4[i];
      const x5 = r5[i];
      const step3 = fround(K * r1[i]);
      const step4 = fround(0 - (gamma * x3 + gamma * step3));
      const step5 = fround(x3 - (beta * x4 + beta * step4));
      r1[i] = step3;
      r2[i] = step4;
      r3[i] = step5;
      r4[i] = x4 - (alpha * x5 + alpha * step5);
    }
  } else if (((s + 1) & 3) === 0) {
    for (let i = RING_PADDING; i < end; i++) {
      const x2 = r2[i];
      const x3 = r3[i];
      const x4 = r4[i];
      const x5 = r5[i];
      const step2 = fround(r0[i] * K_);
      const step3 = fround(K * r1[i] - delta * x2 - delta * step2);
      const step4 = fround(x2 - (gamma * x3 + gamma * step3));
      const step5 = fround(x3 - (beta * x4 + beta * step4));
      r0[i] = step2;
      r1[i] = step3;
      r2[i] = step4;
      r3[i] = step5;
      r4[i] = x4 - (alpha * x5 + alpha * step5);
    }
  } else {
    for (let i = RING_PADDING; i < end; i++) {
      const x2 = r2[i];
      const x3 = r3[i];
      const x4 = r4[i];
      const x5 = r5[i];
      const step2 = fround(r0[i] * K_);
      const step3 = fround(K * r1[i] - delta * step2 - delta * x2);
      const step4 = fround(x2 - (gamma * x3 + gamma * step3));
      const step5 = fround(x3 - (beta * x4 + beta * step4));
      r0[i] = step2;
      r1[i] = step3;
      r2[i] = step4;
      r3[i] = step5;
      r4[i] = x4 - (alpha * x5 + alpha * step5);
    }
  }
}

/**
 * Runs the irreversible `filter` over a line in one pass.
 * @param {Float32Array} x
 * @param {number} offset
 * @param {number} length
 * @param {number} i0Parity - Parity of the line's origin.
 */
function filterFusedIrreversible(x, offset, length, i0Parity) {
  offset |= 0;
  i0Parity &= 1;
  const i1Parity = (i0Parity + length) & 1;
  const m = (length - i1Parity + i0Parity) >> 1;
  const o = offset - i0Parity;

  const alpha = -1.586134342059924;
  const beta = -0.052980118572961;
  const gamma = 0.882911075530934;
  const delta = 0.443506852043971;
  const K = 1.230174104914001;
  const K_ = 1 / K;
  // Round each step's output to single precision as storing into `x` between passes in `filter` does.
  const fround = Math.fround;

  // A front moves along the even samples: at front j, step 2 scales sample j + 1, step 1 & 3 updates j, step 4 updates j - 1, step 5 j - 2 and step 6 j - 3.
  const scaledM3 = fround(x[o - 3] * K_);
  const scaledM1 = fround(x[o - 1] * K_);
  const scaled1 = fround(x[o + 1] * K_);
  const scaled3 = fround(x[o + 3] * K_);
  const step3M2 = fround(K * x[o - 2] - delta * scaledM3 - delta * scaledM1);
  const step3At0 = fround(K * x[o] - delta * scaled1 - delta * scaledM1);
  const step3At2 = fround(K * x[o + 2] - delta * scaled1 - delta * scaled3);
  const step4M1 = fround(scaledM1 - (gamma * step3M2 + gamma * step3At0));
  const step4At1 = fround(scaled1 - (gamma * step3At0 + gamma * step3At2));
  const step5At0 = fround(step3At0 - (beta * step4M1 + beta * step4At1));
  x[o] = step5At0;

  let scaled = scaled3;
  let deltaLeft = delta * scaled3;
  let step3 = step3At2;
  let gammaLeft = gamma * step3At2;
  let step4 = step4At1;
  let betaLeft = beta * step4At1;
  let alphaLeft = alpha * step5At0;
  // Step 1 & 3 subtracts its neighbors in `filter`'s order, which alternates along the line.
  let rightFirst = true;
  for (let j = o + 4, jEnd = o + 2 * m + 2; j <= jEnd; j += 2) {
    const nextScaled = fround(x[j + 1] * K_);
    const deltaRight = delta * nextScaled;
    const nextStep3 = fround(rightFirst ? K * x[j] - deltaRight - deltaLeft : K * x[j] - deltaLeft - deltaRight);
    const gammaRight = gamma * nextStep3;
    const nextStep4 = fround(scaled - (gammaLeft + gammaRight));
    const betaRight = beta * nextStep4;
    const step5 = fround(step3 - (betaLeft + betaRight));
    const alphaRight = alpha * step5;
    x[j - 3] = step4 - (alphaLeft + alphaRight);
    x[j - 2] = step5;
    scaled = nextScaled;
    deltaLeft = deltaRight;
    step3 = nextStep3;
    gammaLeft = gammaRight;
    step4 = nextStep4;
    betaLeft = betaRight;
    alphaLeft = alphaRight;
    rightFirst = !rightFirst;
  }
}

/**
 * Runs `filterFusedIrreversible` over a line whose high-pass samples are all zero.
 * @param {Float32Array} x
 * @param {number} offset
 * @param {number} length
 * @param {number} i0Parity - Parity of the line's origin.
 */
function filterZeroDetailIrreversible(x, offset, length, i0Parity) {
  offset |= 0;
  i0Parity &= 1;
  const i1Parity = (i0Parity + length) & 1;
  const m = (length - i1Parity + i0Parity) >> 1;
  const o = offset - i0Parity;

  const alpha = -1.586134342059924;
  const beta = -0.052980118572961;
  const gamma = 0.882911075530934;
  const K = 1.230174104914001;
  const fround = Math.fround;

  const step3M2 = fround(K * x[o - 2]);
  const step3At0 = fround(K * x[o]);
  const step3At2 = fround(K * x[o + 2]);
  const step4M1 = fround(0 - (gamma * step3M2 + gamma * step3At0));
  const step4At1 = fround(0 - (gamma * step3At0 + gamma * step3At2));
  const step5At0 = fround(step3At0 - (beta * step4M1 + beta * step4At1));
  x[o] = step5At0;

  let step3 = step3At2;
  let gammaLeft = gamma * step3At2;
  let step4 = step4At1;
  let betaLeft = beta * step4At1;
  let alphaLeft = alpha * step5At0;
  for (let j = o + 4, jEnd = o + 2 * m + 2; j <= jEnd; j += 2) {
    const nextStep3 = fround(K * x[j]);
    const gammaRight = gamma * nextStep3;
    const nextStep4 = fround(0 - (gammaLeft + gammaRight));
    const betaRight = beta * nextStep4;
    const step5 = fround(step3 - (betaLeft + betaRight));
    const alphaRight = alpha * step5;
    x[j - 3] = step4 - (alphaLeft + alphaRight);
    x[j - 2] = step5;
    step3 = nextStep3;
    gammaLeft = gammaRight;
    step4 = nextStep4;
    betaLeft = betaRight;
    alphaLeft = alphaRight;
  }
}

class IrreversibleTransform extends Transform {
  /** How far past each edge `filter` reaches, in samples. */
  edgeRows = 3;

  liftRows = liftRowsIrreversible;

  liftRowsFused = liftRowsFusedIrreversible;

  filterFused = filterFusedIrreversible;

  filterZeroDetail = filterZeroDetailIrreversible;

  // i0Parity = parity of the first coefficient's reference-grid index.
  // An odd start shifts every lifting step.
  filter(x, offset, length, i0Parity) {
    offset |= 0;
    i0Parity &= 1;
    const i1Parity = (i0Parity + length) & 1;
    // m = floor(i1/2) - floor(i0/2).
    const m = (length - i1Parity + i0Parity) >> 1;
    const o = offset - i0Parity;
    let j;
    let n;
    let current;
    let next;

    const alpha = -1.586134342059924;
    const beta = -0.052980118572961;
    const gamma = 0.882911075530934;
    const delta = 0.443506852043971;
    const K = 1.230174104914001;
    const K_ = 1 / K;

    // step 1 is combined with step 3

    // step 2
    j = o - 3;
    for (n = m + 4; n--; j += 2) {
      x[j] *= K_;
    }

    // step 1 & 3
    j = o - 2;
    current = delta * x[j - 1];
    for (n = m + 3; n--; j += 2) {
      next = delta * x[j + 1];
      x[j] = K * x[j] - current - next;
      if (n--) {
        j += 2;
        current = delta * x[j + 1];
        x[j] = K * x[j] - current - next;
      } else {
        break;
      }
    }

    // step 4
    j = o - 1;
    current = gamma * x[j - 1];
    for (n = m + 2; n--; j += 2) {
      next = gamma * x[j + 1];
      x[j] -= current + next;
      if (n--) {
        j += 2;
        current = gamma * x[j + 1];
        x[j] -= current + next;
      } else {
        break;
      }
    }

    // step 5
    j = o;
    current = beta * x[j - 1];
    for (n = m + 1; n--; j += 2) {
      next = beta * x[j + 1];
      x[j] -= current + next;
      if (n--) {
        j += 2;
        current = beta * x[j + 1];
        x[j] -= current + next;
      } else {
        break;
      }
    }

    // step 6
    if (m !== 0) {
      j = o + 1;
      current = alpha * x[j - 1];
      for (n = m; n--; j += 2) {
        next = alpha * x[j + 1];
        x[j] -= current + next;
        if (n--) {
          j += 2;
          current = alpha * x[j + 1];
          x[j] -= current + next;
        } else {
          break;
        }
      }
    }
  }
}

/**
 * Runs the opening vertical reversible lifting step at odd row s (s < 3).
 * @param {Array<Float32Array>} rows
 * @param {number} s
 * @param {number} end - Index past the row's last sample.
 * @param {boolean} zero - Whether row s is uncoded (all zero).
 * @param {boolean} zeroAbove - Whether row s - 2 is uncoded (all zero).
 */
function liftRowsReversible(rows, s, end, zero, zeroAbove) {
  let i;
  let up;
  let x;
  let down;

  if (s >= 1 && !(zero && zeroAbove)) {
    up = rows[(s - 2) & RING_MASK];
    x = rows[(s - 1) & RING_MASK];
    down = rows[s & RING_MASK];
    for (i = RING_PADDING; i < end; i++) {
      x[i] -= (up[i] + down[i] + 2) >> 2;
    }
  }
}

/**
 * Runs both vertical reversible lifting steps in a single column pass at odd row s (s >= 3).
 * @param {Array<Float32Array>} rows
 * @param {number} s
 * @param {number} end - Index past the row's last sample.
 * @param {boolean} zero - Whether rows s and s - 2 are both uncoded (all zero).
 */
function liftRowsFusedReversible(rows, s, end, zero) {
  // The even row's new value stays in a local, rounded to single precision as the store to its row would round it.
  const fround = Math.fround;
  const r0 = rows[s & RING_MASK];
  const r1 = rows[(s - 1) & RING_MASK];
  const r2 = rows[(s - 2) & RING_MASK];
  const r3 = rows[(s - 3) & RING_MASK];
  if (zero) {
    for (let i = RING_PADDING; i < end; i++) {
      r2[i] = (r3[i] + r1[i]) >> 1;
    }
  } else {
    for (let i = RING_PADDING; i < end; i++) {
      const odd = r2[i];
      const above = r3[i];
      const even = fround(r1[i] - ((odd + r0[i] + 2) >> 2));
      r1[i] = even;
      r2[i] = odd + ((above + even) >> 1);
    }
  }
}

/**
 * Runs the reversible `filter` over a line in one pass.
 * @param {Float32Array} x
 * @param {number} offset
 * @param {number} length
 * @param {number} i0Parity - Parity of the line's origin.
 */
function filterFusedReversible(x, offset, length, i0Parity) {
  offset |= 0;
  i0Parity &= 1;
  const i1Parity = (i0Parity + length) & 1;
  const m = (length - i1Parity + i0Parity) >> 1;
  const o = offset - i0Parity;
  const e = o + 2 * m;
  let left;
  let right = x[o + 1];
  // Each updated even sample is read back from the row, which rounds it to single precision.
  x[o] -= (x[o - 1] + right + 2) >> 2;
  let evenLeft = x[o];
  for (let j = o + 2; j <= e; j += 2) {
    left = right;
    right = x[j + 1];
    x[j] -= (left + right + 2) >> 2;
    const even = x[j];
    x[j - 1] = left + ((evenLeft + even) >> 1);
    evenLeft = even;
  }
}

/**
 * Runs the reversible `filter` over a line whose high-pass samples are all zero.
 * @param {Float32Array} x
 * @param {number} offset
 * @param {number} length
 * @param {number} i0Parity - Parity of the line's origin.
 */
function filterZeroDetailReversible(x, offset, length, i0Parity) {
  offset |= 0;
  i0Parity &= 1;
  const i1Parity = (i0Parity + length) & 1;
  const m = (length - i1Parity + i0Parity) >> 1;
  let j;
  let n;

  for (j = offset + 1 - i0Parity, n = m; n--; j += 2) {
    x[j] = (x[j - 1] + x[j + 1]) >> 1;
  }
}

class ReversibleTransform extends Transform {
  /** How far past each edge `filter` reaches, in samples. */
  edgeRows = 1;

  liftRows = liftRowsReversible;

  liftRowsFused = liftRowsFusedReversible;

  filterFused = filterFusedReversible;

  filterZeroDetail = filterZeroDetailReversible;

  // i0Parity = parity of the first coefficient's reference-grid index.
  // An odd start shifts the lifting updates left by one.
  filter(x, offset, length, i0Parity) {
    offset |= 0;
    i0Parity &= 1;
    const i1Parity = (i0Parity + length) & 1;
    const m = (length - i1Parity + i0Parity) >> 1;
    let j;
    let n;

    for (j = offset - i0Parity, n = m + 1; n--; j += 2) {
      x[j] -= (x[j - 1] + x[j + 1] + 2) >> 2;
    }

    for (j = offset + 1 - i0Parity, n = m; n--; j += 2) {
      x[j] += (x[j - 1] + x[j + 1]) >> 1;
    }
  }
}
