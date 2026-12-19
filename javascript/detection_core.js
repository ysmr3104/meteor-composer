//============================================================================
// detection_core.js - Pure JavaScript detection core for MeteorComposer
//
// Everything in this file is pure: it operates on plain arrays and never
// touches PJSR. That is deliberate. The PJSR layer converts an image to
//
//   { data: Float64Array|Array, width: int, height: int }
//
// via ImageWindow.open -> getLuminance -> resample -> toMatrix -> toArray,
// and everything downstream lives here so it can be tested under Node.js.
// See docs/tests.md section 2.
//
// Runs under both PJSR and Node.js (ES5 style, var only).
//============================================================================

// --- Field helpers ---------------------------------------------------------

function makeField(width, height) {
   return {
      data: new Float64Array(width * height),
      width: width,
      height: height
   };
}

// --- Downsampling ----------------------------------------------------------

// Block reduction by an integer factor. Partial blocks at the right and bottom
// edges are handled by using whatever samples exist, so the caller does not
// have to pad.
//
// mode:
//   "mean"   flux preserving, keeps thin features visible
//   "median" rejects thin features, which is what a background model wants
function downsample(field, factor, mode, mask) {
   if (factor < 1) {
      throw new Error("downsample: factor must be >= 1");
   }
   if (factor === 1) {
      return { data: new Float64Array(field.data), width: field.width, height: field.height };
   }
   var outW = Math.max(1, Math.ceil(field.width / factor));
   var outH = Math.max(1, Math.ceil(field.height / factor));
   var out = makeField(outW, outH);
   // Which blocks had anything to average. Blocks that were entirely masked
   // have no value of their own, and the difference between "no value" and
   // "the value zero" is what fillMissingBlocks exists for.
   out.known = new Uint8Array(outW * outH);
   var block = [];

   for (var by = 0; by < outH; ++by) {
      for (var bx = 0; bx < outW; ++bx) {
         var x0 = bx * factor, y0 = by * factor;
         var x1 = Math.min(x0 + factor, field.width);
         var y1 = Math.min(y0 + factor, field.height);
         var n = 0, sum = 0;
         block.length = 0;
         for (var y = y0; y < y1; ++y) {
            var row = y * field.width;
            for (var x = x0; x < x1; ++x) {
               // A masked sample takes no part. For the background model this
               // is the whole point: a block straddling the edge of the data
               // would otherwise take the median of a mixture of sky and
               // nothing, which is lower than the sky - and subtracting a
               // background that is too low leaves the sky standing above zero
               // in a line along that edge. See noDataMask.
               if (mask && !mask[row + x]) {
                  continue;
               }
               var v = field.data[row + x];
               if (mode === "median") {
                  block.push(v);
               } else {
                  sum += v;
               }
               ++n;
            }
         }
         var have = (mode === "median") ? block.length > 0 : n > 0;
         out.known[by * outW + bx] = have ? 1 : 0;
         out.data[by * outW + bx] = !have ? 0
            : (mode === "median" ? medianOf(block) : sum / n);
      }
   }
   return out;
}

// Give the blocks that had nothing in them a value taken from their
// neighbours.
//
// Leaving them at zero was the original behaviour, on the reasoning that
// nothing is detected inside a masked region so the value cannot matter. That
// reasoning is wrong, and the cost was measured: with a `bottom 21%` exclusion
// mask on 1045 fixed-tripod frames, a straight line spanning the entire width
// of the field was detected in 1041 of them, four samples above the mask
// boundary. Moving the mask moved the line with it - 10% put it at y=445, 21%
// at y=395, 40% at y=299 - and removing the mask removed the line.
//
// The mechanism is the expansion below. It is bilinear, so a block of zero
// under the boundary pulls the model down for the real samples ABOVE it.
// Subtracting a background that is too low leaves the sky standing above zero
// in a line along that edge - which is precisely the failure downsample's own
// comment describes for a block straddling the edge, reappearing one block up.
//
// Filled from the nearest blocks that do have a value, spreading outwards a
// ring at a time. Within one pass only values that were already known are
// read, so the fill cannot feed on itself and drift.
//
// Nothing is invented that the neighbours do not already say, and nothing is
// detected inside the filled region anyway: the mask still keeps those samples
// out of the threshold. What changes is only that the region stops dragging
// its surroundings.
function fillMissingBlocks(coarse) {
   var known = coarse.known;
   if (!known) {
      return coarse;
   }
   var data = coarse.data;
   var w = coarse.width, h = coarse.height;
   var missing = 0, i;
   for (i = 0; i < known.length; ++i) {
      if (!known[i]) {
         ++missing;
      }
   }
   // Nothing to fill, or nothing to fill from.
   if (missing === 0 || missing === known.length) {
      return coarse;
   }

   var cur = new Uint8Array(known);
   while (missing > 0) {
      var next = new Uint8Array(cur);
      var filledThisPass = 0;
      for (var y = 0; y < h; ++y) {
         for (var x = 0; x < w; ++x) {
            var at = y * w + x;
            if (cur[at]) {
               continue;
            }
            var sum = 0, n = 0;
            for (var dy = -1; dy <= 1; ++dy) {
               var ny = y + dy;
               if (ny < 0 || ny >= h) {
                  continue;
               }
               for (var dx = -1; dx <= 1; ++dx) {
                  var nx = x + dx;
                  if (nx < 0 || nx >= w || (dx === 0 && dy === 0)) {
                     continue;
                  }
                  var at2 = ny * w + nx;
                  if (cur[at2]) {
                     sum += data[at2];
                     ++n;
                  }
               }
            }
            if (n > 0) {
               data[at] = sum / n;
               next[at] = 1;
               ++filledThisPass;
            }
         }
      }
      if (filledThisPass === 0) {
         // Unreachable while at least one block is known and the grid is
         // connected, but a loop that cannot end is worse than a gap.
         break;
      }
      missing -= filledThisPass;
      cur = next;
   }
   return coarse;
}

// Bilinear expansion back to a target size. Used to turn a coarse background
// model into a full-resolution one.
function upsample(field, width, height) {
   var out = makeField(width, height);
   var sx = (width > 1) ? (field.width - 1) / (width - 1) : 0;
   var sy = (height > 1) ? (field.height - 1) / (height - 1) : 0;

   for (var y = 0; y < height; ++y) {
      var fy = y * sy;
      var y0 = Math.floor(fy);
      var y1 = Math.min(y0 + 1, field.height - 1);
      var wy = fy - y0;
      for (var x = 0; x < width; ++x) {
         var fx = x * sx;
         var x0 = Math.floor(fx);
         var x1 = Math.min(x0 + 1, field.width - 1);
         var wx = fx - x0;

         var v00 = field.data[y0 * field.width + x0];
         var v01 = field.data[y0 * field.width + x1];
         var v10 = field.data[y1 * field.width + x0];
         var v11 = field.data[y1 * field.width + x1];

         out.data[y * width + x] =
            v00 * (1 - wx) * (1 - wy) +
            v01 * wx * (1 - wy) +
            v10 * (1 - wx) * wy +
            v11 * wx * wy;
      }
   }
   return out;
}

// Flatten large-scale structure: model the background by median-reducing the
// field, expand the model back, and subtract.
//
// Median reduction is what makes this safe for our purpose. A meteor occupies
// a small fraction of any block it crosses, so it does not survive into the
// model and is therefore not subtracted away from the residual.
function removeBackground(field, factor, mask) {
   var coarse = fillMissingBlocks(downsample(field, factor, "median", mask));
   var model = upsample(coarse, field.width, field.height);
   var out = makeField(field.width, field.height);
   for (var i = 0; i < field.data.length; ++i) {
      out.data[i] = field.data[i] - model.data[i];
   }
   return out;
}

// --- Robust statistics -----------------------------------------------------

function medianOf(values) {
   var n = values.length;
   if (n === 0) {
      return 0;
   }
   var sorted = Array.prototype.slice.call(values);
   sorted.sort(function (a, b) { return a - b; });
   var mid = n >> 1;
   return (n % 2 === 1) ? sorted[mid] : 0.5 * (sorted[mid - 1] + sorted[mid]);
}

// Median absolute deviation. Optionally restricted to samples where
// mask[i] is truthy, so excluded regions cannot inflate the estimate.
//
// This ordering matters: applying the mask AFTER computing MAD would let a
// bright foreground raise the threshold across the whole frame and silently
// destroy sensitivity in the sky (docs/requirements.md 5.4).
function mad(data, mask) {
   var values = collect(data, mask);
   if (values.length === 0) {
      return { median: 0, mad: 0, sigma: 0 };
   }
   var med = medianOf(values);
   var deviations = new Array(values.length);
   for (var i = 0; i < values.length; ++i) {
      deviations[i] = Math.abs(values[i] - med);
   }
   var m = medianOf(deviations);
   return { median: med, mad: m, sigma: 1.4826 * m };
}

function collect(data, mask) {
   var values = [];
   for (var i = 0; i < data.length; ++i) {
      if (!mask || mask[i]) {
         values.push(data[i]);
      }
   }
   return values;
}

// --- Thresholding ----------------------------------------------------------

// Binarise at median + k*sigma, honouring an optional inclusion mask.
function threshold(field, k, mask) {
   var stats = mad(field.data, mask);
   var level = stats.median + k * stats.sigma;
   var out = new Uint8Array(field.data.length);
   for (var i = 0; i < field.data.length; ++i) {
      out[i] = ((!mask || mask[i]) && field.data[i] > level) ? 1 : 0;
   }
   return { binary: out, level: level, stats: stats };
}

// --- Connected components --------------------------------------------------

// Iterative flood fill. Recursion would blow the stack on a long trail, and a
// meteor can easily be several hundred pixels.
//
// connectivity: 4 or 8. Default 8, because a diagonal trail one pixel wide is
// disconnected under 4-connectivity.
function connectedComponents(binary, width, height, connectivity) {
   var conn = (connectivity === 4) ? 4 : 8;
   var labels = new Int32Array(width * height);
   var components = [];
   var stack = [];
   var dx8 = [-1, 0, 1, -1, 1, -1, 0, 1];
   var dy8 = [-1, -1, -1, 0, 0, 1, 1, 1];
   var dx4 = [0, -1, 1, 0];
   var dy4 = [-1, 0, 0, 1];
   var dx = (conn === 8) ? dx8 : dx4;
   var dy = (conn === 8) ? dy8 : dy4;

   for (var seed = 0; seed < binary.length; ++seed) {
      if (binary[seed] === 0 || labels[seed] !== 0) {
         continue;
      }
      var id = components.length + 1;
      var pixels = [];
      stack.length = 0;
      stack.push(seed);
      labels[seed] = id;

      while (stack.length > 0) {
         var idx = stack.pop();
         var x = idx % width;
         var y = (idx - x) / width;
         pixels.push({ x: x, y: y, w: 1 });

         for (var d = 0; d < dx.length; ++d) {
            var nx = x + dx[d], ny = y + dy[d];
            if (nx < 0 || ny < 0 || nx >= width || ny >= height) {
               continue;
            }
            var nidx = ny * width + nx;
            if (binary[nidx] !== 0 && labels[nidx] === 0) {
               labels[nidx] = id;
               stack.push(nidx);
            }
         }
      }
      components.push({ id: id, pixels: pixels });
   }
   return { components: components, labels: labels };
}

// --- Moments ---------------------------------------------------------------

// Second-order central moments of a weighted point set.
//
// applySheppard corrects for the fact that pixel data is binned: the variance
// of N equally spaced integers is (N^2-1)/12 rather than the continuous
// N^2/12. Adding 1/12 to the diagonal moments recovers the continuous value,
// which
//   - makes a w x h rectangle come out at exactly w/h elongation, and
//   - keeps a one-pixel-wide line finite instead of dividing by zero.
// It is only valid for axis-aligned binning, so callers working with already
// rotated real coordinates should pass false.
function computeMoments(points, applySheppard) {
   var sheppard = (applySheppard === undefined) ? true : applySheppard;
   var n = points.length;
   if (n === 0) {
      return null;
   }

   var sw = 0, sx = 0, sy = 0;
   var i, p;
   for (i = 0; i < n; ++i) {
      p = points[i];
      var w = (p.w === undefined) ? 1 : p.w;
      sw += w;
      sx += p.x * w;
      sy += p.y * w;
   }
   if (sw === 0) {
      return null;
   }
   var cx = sx / sw, cy = sy / sw;

   var m20 = 0, m02 = 0, m11 = 0;
   for (i = 0; i < n; ++i) {
      p = points[i];
      var wi = (p.w === undefined) ? 1 : p.w;
      var ddx = p.x - cx, ddy = p.y - cy;
      m20 += wi * ddx * ddx;
      m02 += wi * ddy * ddy;
      m11 += wi * ddx * ddy;
   }
   m20 /= sw;
   m02 /= sw;
   m11 /= sw;

   if (sheppard) {
      m20 += 1 / 12;
      m02 += 1 / 12;
   }

   // Eigenvalues of [[m20, m11], [m11, m02]].
   var trace = m20 + m02;
   var diff = m20 - m02;
   var root = Math.sqrt(diff * diff + 4 * m11 * m11);
   var lambda1 = 0.5 * (trace + root);
   var lambda2 = 0.5 * (trace - root);
   if (lambda2 < 0) {
      lambda2 = 0;
   }

   var elongation = (lambda2 > 0) ? Math.sqrt(lambda1 / lambda2) : Infinity;

   // Orientation of the major axis, in degrees, measured from +x towards +y
   // and folded into [0, 180) because a line has no direction.
   var angle = 0.5 * Math.atan2(2 * m11, diff) * 180 / Math.PI;
   while (angle < 0) {
      angle += 180;
   }
   while (angle >= 180) {
      angle -= 180;
   }

   return {
      count: n,
      weight: sw,
      cx: cx,
      cy: cy,
      m20: m20,
      m02: m02,
      m11: m11,
      lambda1: lambda1,
      lambda2: lambda2,
      elongation: elongation,
      angle: angle,
      // Equivalent extents of a uniform rectangle with the same moments.
      majorLength: Math.sqrt(12 * lambda1),
      minorLength: Math.sqrt(12 * lambda2)
   };
}

// Axis-aligned bounding box of a component.
//
// Needed by the UI for click hit-testing and for the optional axis-aligned
// overlay. Note that for a diagonal trail this box is much larger than the
// trail itself, which is why the endpoints below are reported separately and
// why an oriented box (centre + angle + majorLength/minorLength) is the better
// overlay shape when candidates are crowded.
function computeBoundingBox(points) {
   if (points.length === 0) {
      return null;
   }
   var left = points[0].x, right = points[0].x;
   var top = points[0].y, bottom = points[0].y;
   for (var i = 1; i < points.length; ++i) {
      var p = points[i];
      if (p.x < left) {
         left = p.x;
      }
      if (p.x > right) {
         right = p.x;
      }
      if (p.y < top) {
         top = p.y;
      }
      if (p.y > bottom) {
         bottom = p.y;
      }
   }
   return {
      left: left, top: top, right: right, bottom: bottom,
      width: right - left + 1,
      height: bottom - top + 1
   };
}

// Endpoints of a component, taken as the extreme projections onto the major
// axis. More useful than a bounding box: a diagonal trail's bounding box
// corners are not on the trail.
function computeEndpoints(points, moments) {
   var rad = moments.angle * Math.PI / 180;
   var ux = Math.cos(rad), uy = Math.sin(rad);
   var tMin = Infinity, tMax = -Infinity;
   var pMin = null, pMax = null;

   for (var i = 0; i < points.length; ++i) {
      var p = points[i];
      var t = (p.x - moments.cx) * ux + (p.y - moments.cy) * uy;
      if (t < tMin) {
         tMin = t;
         pMin = p;
      }
      if (t > tMax) {
         tMax = t;
         pMax = p;
      }
   }
   return {
      x0: pMin.x, y0: pMin.y,
      x1: pMax.x, y1: pMax.y,
      length: tMax - tMin
   };
}

// --- Detection -------------------------------------------------------------

var DEFAULT_OPTIONS = {
   backgroundFactor: 8,   // block size of the background model
   k: 5.0,                // threshold in robust sigmas
   connectivity: 8,
   minPixels: 12,         // reject cosmic-ray hits and single hot pixels
   minElongation: 6.0,    // stars sit near 1; a meteor is tens to hundreds
   minLength: 10.0,       // in samples of the working (downsampled) field

   // A second way through the shape test, for bright trails. Thresholding
   // outlines a trail together with the glow around it, and the brighter the
   // trail the wider the outline: the length stays, the width grows, and the
   // elongation falls below minElongation although nobody would call it round.
   // The CORE - the samples within coreFraction of the way from the threshold up
   // to the component's own peak - keeps the trail's shape, so a component whose
   // core is at least minCoreElongation elongated passes too. Measured: a trail
   // outlined at 4.7 had a core at 9.0, and one outlined at 4.1 a core at 18.
   minCoreElongation: 10.0,
   coreFraction: 0.5,
   coreMinPixels: 4,      // fewer than this and the core has no shape to measure

   // Keep the samples that hold no data out of the background model and the
   // statistics. WBPP leaves them wherever registration moved a frame off the
   // canvas; see noDataMask for what including them costs.
   excludeNoData: true,

   // How far the exclusion extends past a sample with no data, in samples. One
   // covers the ring that straddles the boundary and holds a fraction of the
   // sky.
   noDataDilation: 1,

   // How close to the edge of the data a candidate's pixel counts as touching
   // it, when measuring edgeContact.
   edgeContactReach: 2
};

function mergeDetectionOptions(options) {
   var out = {};
   for (var k in DEFAULT_OPTIONS) {
      out[k] = DEFAULT_OPTIONS[k];
   }
   if (options) {
      for (var j in options) {
         if (options[j] !== undefined) {
            out[j] = options[j];
         }
      }
   }
   return out;
}

// Samples that hold no data at all.
//
// WBPP writes registered frames into a fixed canvas, so wherever the alignment
// moved a frame off that canvas there is nothing: exactly zero. On this night
// one frame in a handful carried a diagonal wedge of it covering nearly 40% of
// the field, and every frame carried a strip a few samples wide down one side.
// It is a property of the output, not a fault to be fixed upstream.
//
// It has to be kept out of two calculations.
//
// The background model, first and most importantly. A median over a block that
// straddles the edge of the data comes out between the sky and nothing, so
// subtracting it leaves the sky standing above zero along that edge - and a line
// detector then finds that edge, correctly, as a line. Six of the candidates an
// operator reported as obviously-not-meteors were exactly this: one sample wide,
// running parallel to an edge.
//
// And the robust statistics. Measured on a frame that was 38% empty, the MAD
// came out 6.50e-5 against 2.39e-5 over the sky alone - the spread between two
// populations, not the noise of either - which put the threshold 29% too high
// and made the whole frame LESS sensitive. That direction was a surprise: the
// guess had been that a dark region drags the median down and makes it
// over-sensitive. It does drag the median down, and the MAD swamps it.
//
// Returned in the same sense as the mask detectCandidates already takes: 1
// means usable. `dilate` extends it over the samples that straddle the edge,
// which hold a fraction of the sky and are not representative of either side.
function noDataMask(field, dilate) {
   var reach = dilate === undefined ? 1 : Math.max(0, Math.floor(dilate));
   var empty = new Uint8Array(field.data.length);
   var found = 0;
   var i;
   for (i = 0; i < field.data.length; ++i) {
      // EXACTLY zero, or not a number at all. Nothing weaker will do.
      //
      // "Not positive" was tried first and it is wrong: sky noise about a
      // subtracted background is negative half the time, so on a field like
      // that it marked half the samples as missing and, with the dilation,
      // left nothing to detect in. Registration writes exact zeros where the
      // canvas has no frame under it, and a sample averaging sixty-four such
      // pixels is exactly zero too. Noise essentially never is.
      var v = field.data[i];
      if (v === 0 || !isFinite(v)) {
         empty[i] = 1;
         ++found;
      }
   }

   var usable = new Uint8Array(field.data.length);
   for (i = 0; i < usable.length; ++i) {
      usable[i] = 1;
   }

   // Only meaningful when most of the field holds sky. A frame with holes in it
   // is what this is for; a field that is mostly at or below zero is something
   // else - a synthetic fixture built on a zero background, or a frame whose
   // calibration went wrong - and calling nearly all of it "no data" would
   // leave nothing to detect in and nothing to compute statistics from.
   //
   // Doing nothing is the right answer there. Guessing is not.
   if (found === 0 || found * 2 >= field.data.length) {
      return { usable: usable, emptyCount: found, applied: false };
   }

   for (var y = 0; y < field.height; ++y) {
      for (var x = 0; x < field.width; ++x) {
         if (!empty[y * field.width + x]) {
            continue;
         }
         var yFrom = Math.max(0, y - reach), yTo = Math.min(field.height - 1, y + reach);
         var xFrom = Math.max(0, x - reach), xTo = Math.min(field.width - 1, x + reach);
         for (var ny = yFrom; ny <= yTo; ++ny) {
            for (var nx = xFrom; nx <= xTo; ++nx) {
               usable[ny * field.width + nx] = 0;
            }
         }
      }
   }
   return { usable: usable, emptyCount: found, applied: true };
}

// How much of a candidate lies along the edge of the data.
//
// Measured, rather than turned into a rejection here, because the obvious
// rejection is wrong: a candidate NEAR an edge is not suspicious. A visual
// meteor of this night - one of the nine the recall gate rests on - comes within
// 4 px of the border, and two more meteors do as well. Excluding a band along
// the edge would take them with it.
//
// What separates them is whether the candidate runs ALONG the boundary or merely
// touches it. Measured over the eight reported artefacts and four meteors, this
// came out 49% to 100% for the artefacts and 0% to 5% for the meteors, so the
// two do not overlap and the number is worth carrying.
//
// The judgement is left to the classifier, where it becomes a score and a reason
// the operator can read, instead of a candidate that silently never existed.
// `pixels` are the {x, y, w} objects connectedComponents produces, not indices.
// Written for indices first, which made pixels[i] % width a NaN, usable[NaN] an
// undefined, and every pixel of every candidate "next to no data" - so THIRTEEN
// of the thirty-one ground-truth meteors, three of them from the recall gate,
// were being scored as artefacts. The unit test passed throughout, because it
// was written against the same wrong assumption and handed the function plain
// indices. It now builds its pixels with connectedComponents.
function edgeContact(pixels, usable, width, height, reach) {
   var r = reach === undefined ? 2 : Math.max(1, Math.floor(reach));
   var touching = 0;
   for (var i = 0; i < pixels.length; ++i) {
      var x = pixels[i].x;
      var y = pixels[i].y;
      var near = false;
      for (var dy = -r; dy <= r && !near; ++dy) {
         for (var dx = -r; dx <= r; ++dx) {
            var nx = x + dx, ny = y + dy;
            // Beyond the array there is no data either, and a candidate lying
            // along the outermost column is the same finding as one lying along
            // a wedge.
            if (nx < 0 || ny < 0 || nx >= width || ny >= height) {
               near = true;
               break;
            }
            if (!usable[ny * width + nx]) {
               near = true;
               break;
            }
         }
      }
      if (near) {
         ++touching;
      }
   }
   return pixels.length > 0 ? touching / pixels.length : 0;
}

// Run the screening pass over one field.
//
// mask, if given, is a Uint8Array of the same length as field.data where 0
// marks samples to exclude. It is applied before the statistics are computed.
// The elongation of a component's core: the samples at least coreFraction of
// the way from the threshold level up to the component's own peak. 0 when the
// core is too small to have a shape. See DEFAULT_OPTIONS.minCoreElongation.
function coreElongationOf(pixels, data, width, level, opt) {
   var peak = -Infinity;
   var i, v;
   for (i = 0; i < pixels.length; ++i) {
      v = data[pixels[i].y * width + pixels[i].x];
      if (v > peak) {
         peak = v;
      }
   }
   var cut = level + opt.coreFraction * (peak - level);
   var core = [];
   for (i = 0; i < pixels.length; ++i) {
      if (data[pixels[i].y * width + pixels[i].x] >= cut) {
         core.push(pixels[i]);
      }
   }
   if (core.length < opt.coreMinPixels) {
      return 0;
   }
   var cm = computeMoments(core, true);
   return cm === null ? 0 : cm.elongation;
}

function detectCandidates(field, options, mask) {
   var opt = mergeDetectionOptions(options);

   // The samples that hold no data, combined with whatever the caller excluded.
   //
   // They are kept out of the background model and out of the statistics, and
   // NOT out of the thresholding: a meteor is allowed to reach the edge of the
   // frame, and several real ones do.
   var noData = opt.excludeNoData
      ? noDataMask(field, opt.noDataDilation)
      : { usable: null, emptyCount: 0, applied: false };
   if (!noData.applied) {
      noData = { usable: null, emptyCount: noData.emptyCount, applied: false };
   }
   var usable = noData.usable;
   if (usable !== null && mask) {
      usable = new Uint8Array(usable.length);
      for (var u = 0; u < usable.length; ++u) {
         usable[u] = (noData.usable[u] && mask[u]) ? 1 : 0;
      }
   } else if (usable === null) {
      usable = mask ? mask : null;
   }

   var flat = removeBackground(field, opt.backgroundFactor, usable);
   var th = threshold(flat, opt.k, usable);
   var cc = connectedComponents(th.binary, field.width, field.height, opt.connectivity);

   var candidates = [];
   // Only when asked: the elongation of every component big enough to count as
   // a population, whether or not it passes the shape test. The automatic
   // elongation limit is read from this distribution (see autoElongation).
   var elongations = opt.collectElongations ? [] : null;
   var floorPixels = opt.collectElongations
      ? Math.min(opt.minPixels, AUTO_ELONGATION.populationMinPixels)
      : opt.minPixels;
   for (var i = 0; i < cc.components.length; ++i) {
      var pixels = cc.components[i].pixels;
      if (pixels.length < floorPixels) {
         continue;
      }
      var m = computeMoments(pixels, true);
      if (m === null) {
         continue;
      }
      if (elongations !== null && pixels.length >= AUTO_ELONGATION.populationMinPixels) {
         elongations.push(m.elongation);
      }
      if (pixels.length < opt.minPixels) {
         continue;
      }
      var ends = computeEndpoints(pixels, m);
      if (ends.length < opt.minLength) {
         continue;
      }
      var coreElongation = coreElongationOf(pixels, flat.data, field.width,
                                            th.level, opt);
      if (m.elongation < opt.minElongation && coreElongation < opt.minCoreElongation) {
         continue;
      }
      candidates.push({
         // Kept so a later pass can apply the same test at another limit
         // (candidatesAtElongation) without reading the frame again.
         coreElongation: coreElongation,
         cx: m.cx, cy: m.cy,
         x0: ends.x0, y0: ends.y0,
         x1: ends.x1, y1: ends.y1,
         length: ends.length,
         angle: m.angle,
         elongation: m.elongation,
         pixelCount: pixels.length,
         majorLength: m.majorLength,
         minorLength: m.minorLength,
         // How much of it lies along the edge of the data. Recorded, not acted
         // on: see edgeContact.
         edgeContact: noData.usable === null ? 0
            : edgeContact(pixels, noData.usable, field.width, field.height,
                          opt.edgeContactReach),
         // For the UI overlay: axis-aligned box for hit-testing, and the
         // oriented box is (cx, cy, angle, majorLength, minorLength).
         bbox: computeBoundingBox(pixels)
      });
   }
   // One trail can arrive as several components. Thresholding is per-sample,
   // so a trail that dips below the threshold anywhere - a faint stretch, a
   // masked star sitting on it - comes back in pieces.
   //
   // This is not cosmetic. Measured on the 2026-08-12 session, three aircraft
   // survived the strict list because of it: the object was tracked correctly
   // across five to eleven frames and scored down, while a two-sample-long
   // break left a second fragment in the same frame that joined no track and
   // kept full marks. The operator saw an obvious aircraft at the top of the
   // list with nothing said against it.
   //
   // Merging here rather than at the point of use, so that the results file
   // and every reader of it - the UI, evaluate.js, the composite - see the
   // same candidates. Merging at load time would let the file and the screen
   // disagree about what was found.
   var merged = mergeCollinearFragments(candidates);

   return {
      candidates: merged,
      // Before merging, and only when asked: what candidatesAtElongation needs
      // to answer "and at a different limit?" without reading the frame again.
      raw: opt.returnRaw ? candidates : null,
      level: th.level,
      sigma: th.stats.sigma,
      median: th.stats.median,
      componentCount: cc.components.length,
      elongations: elongations,
      noDataSamples: noData.emptyCount,
      fragmentsMerged: candidates.length - merged.length
   };
}

// --- Automatic elongation limit --------------------------------------------
//
// The shape test (minElongation) sits on a cliff. Measured on the 2026-08-12
// session, four of the 31 labelled meteors have an elongation between 6.2 and
// 6.95, and a limit of 7 loses them. A limit that follows the night instead of
// being fixed was asked for by someone whose frames missed a trail at 5.15.
//
// How it is read: almost everything the detector finds is noise, and its
// elongation is a tight, roughly log-normal bunch near 2.3. A trail is an
// OUTLIER of that bunch. So the outliers - and only the outliers - are
// collected, and the limit is a low percentile of them. This is deliberately
// not a percentile of the whole population, which is set by the noise and the
// scenery and says nothing about where the trails start.
//
// Measured on that session (population: components of at least 6 samples):
//   outliers beyond 3.5 robust sigma: 1069
//   10th percentile of them:          6.01  - the hand-tuned default, found
//                                              without being told.
// The result is sensitive to the outlier cut (4 robust sigma gives 7.25, which
// loses meteors), so it is clamped, and the clamp is one-sided on purpose: the
// automatic limit may go LOWER than the default to catch fainter trails, never
// higher. Raising it is the one direction that costs meteors silently.
var AUTO_ELONGATION = {
   populationMinPixels: 6,   // components counted in the distribution
   outlierSigma: 3.5,        // robust sigmas above the median (log scale)
   percentile: 10,           // of the outliers
   floor: 4.0,               // never below this
   ceiling: 6.0,             // never above this: the default
   minPopulation: 2000,      // fewer than this and the distribution means nothing
   minOutliers: 30
};

function percentileOfSorted(sorted, p) {
   var pos = (sorted.length - 1) * p / 100;
   var lo = Math.floor(pos), hi = Math.ceil(pos);
   return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

// elongations: every component's elongation over the whole night.
// Returns { value, mode, reason, rawValue, cut, population, outliers }.
//   mode "auto"     - the value was read from the data
//   mode "fallback" - there was too little to read, and `value` is the default
function autoElongation(elongations) {
   var cfg = AUTO_ELONGATION;
   var fallback = function (reason, n) {
      return { value: DEFAULT_OPTIONS.minElongation, mode: "fallback",
               reason: reason, rawValue: null, cut: null,
               population: n, outliers: 0 };
   };
   var usable = [];
   for (var i = 0; i < elongations.length; ++i) {
      var e = elongations[i];
      if (e > 0 && isFinite(e)) {
         usable.push(e);
      }
   }
   if (usable.length < cfg.minPopulation) {
      return fallback("only " + usable.length + " components to learn from", usable.length);
   }
   var logs = new Array(usable.length);
   for (var j = 0; j < usable.length; ++j) {
      logs[j] = Math.log(usable[j]);
   }
   var centre = medianOf(logs);
   var devs = new Array(logs.length);
   for (var q = 0; q < logs.length; ++q) {
      devs[q] = Math.abs(logs[q] - centre);
   }
   var sigma = 1.4826 * medianOf(devs);
   if (!(sigma > 0)) {
      return fallback("the elongations barely vary", usable.length);
   }
   var cut = Math.exp(centre + cfg.outlierSigma * sigma);
   var outliers = [];
   for (var k = 0; k < usable.length; ++k) {
      if (usable[k] > cut) {
         outliers.push(usable[k]);
      }
   }
   if (outliers.length < cfg.minOutliers) {
      return fallback("only " + outliers.length + " outliers to learn from", usable.length);
   }
   outliers.sort(function (a, b) { return a - b; });
   var raw = percentileOfSorted(outliers, cfg.percentile);
   var value = Math.min(cfg.ceiling, Math.max(cfg.floor, raw));
   return { value: value, mode: "auto",
            reason: value !== raw ? "limited to " + value.toFixed(1) : "",
            rawValue: raw, cut: cut,
            population: usable.length, outliers: outliers.length };
}

// The candidates a run at `minElongation` would have produced, from the
// un-merged candidates of a run at a LOWER limit (detectCandidates with
// returnRaw). Same gate, same merge, so the result is exactly what detecting
// again at that limit gives - which is the property the automatic setting
// relies on, and the one the Small tests hold it to.
//
// Only valid from a limit at or below `minElongation`: a component that failed
// the lower limit is not in `raw` to be found.
function candidatesAtElongation(raw, minElongation, minCoreElongation) {
   var coreLimit = (minCoreElongation === undefined)
      ? DEFAULT_OPTIONS.minCoreElongation : minCoreElongation;
   var kept = [];
   for (var i = 0; i < raw.length; ++i) {
      if (raw[i].elongation >= minElongation || raw[i].coreElongation >= coreLimit) {
         kept.push(raw[i]);
      }
   }
   var merged = mergeCollinearFragments(kept);
   return { candidates: merged, fragmentsMerged: kept.length - merged.length };
}

// candidate_ops.js is a sibling module. Under PJSR the #include concatenation
// puts its functions in the same global scope; under Node it has to be
// required. Same shape as composition.js's trailMaskFunctions().
var _candidateOpsModule = null;

function candidateOpsFunctions() {
   if (_candidateOpsModule === null) {
      _candidateOpsModule = (typeof mergeCollinear === "function")
         ? { mergeCollinear: mergeCollinear }
         : require("./candidate_ops.js");
   }
   return _candidateOpsModule;
}

function mergeCollinearFragments(candidates) {
   if (candidates.length < 2) {
      return candidates;
   }
   return candidateOpsFunctions().mergeCollinear(candidates, null);
}

// --- Exports ---------------------------------------------------------------

if (typeof module !== "undefined") {
   module.exports = {
      makeField: makeField,
      downsample: downsample,
      fillMissingBlocks: fillMissingBlocks,
      upsample: upsample,
      removeBackground: removeBackground,
      medianOf: medianOf,
      mad: mad,
      noDataMask: noDataMask,
      edgeContact: edgeContact,
      threshold: threshold,
      connectedComponents: connectedComponents,
      computeMoments: computeMoments,
      computeEndpoints: computeEndpoints,
      computeBoundingBox: computeBoundingBox,
      detectCandidates: detectCandidates,
      mergeCollinearFragments: mergeCollinearFragments,
      AUTO_ELONGATION: AUTO_ELONGATION,
      autoElongation: autoElongation,
      candidatesAtElongation: candidatesAtElongation,
      DEFAULT_OPTIONS: DEFAULT_OPTIONS
   };
}
