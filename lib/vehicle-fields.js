'use strict';

const DRIVE_TYPES = ['FWD', 'RWD', '4WD', 'AWD'];
const ENGINE_MAX = 40;

function currentYear() {
  return new Date().getFullYear();
}

/** Lenient validation for PATCH /api/vehicles/:id (draft auto-save). */
function applyDraftPatchFromBody(body) {
  const updates = {};
  const errors = [];
  const b = body || {};
  const thisYear = currentYear();

  if ('chassis_number' in b || 'vin' in b) {
    const raw = String(b.chassis_number != null ? b.chassis_number : b.vin || '').trim();
    const vin = raw ? raw.toUpperCase() : '';
    if (vin && !/^[A-Z0-9]{1,17}$/i.test(vin)) {
      errors.push('chassis_number must be alphanumeric, up to 17 characters');
    } else {
      updates.vin = vin;
    }
  }

  if ('status' in b) {
    const status = String(b.status || '').trim().toLowerCase();
    if (status === 'active') {
      errors.push('Use POST /api/vehicles/:id/publish to publish a listing');
    } else {
      updates.status = 'draft';
    }
  }

  if ('make' in b) {
    updates.make = String(b.make == null ? '' : b.make).trim();
  }

  if ('model' in b) {
    updates.model = String(b.model == null ? '' : b.model).trim();
  }

  if ('year' in b) {
    const v = b.year;
    if (v === null || v === undefined) {
      updates.year = 0;
    } else if (v === '') {
      updates.year = 0;
    } else {
      const year = Number(v);
      if (isNaN(year)) {
        errors.push('year must be a number');
      } else if (year !== 0 && (year < 1900 || year > thisYear + 1)) {
        errors.push('year is out of range');
      } else {
        updates.year = year;
      }
    }
  }

  if ('mileage' in b) {
    const v = b.mileage;
    if (v === null || v === undefined) {
      updates.mileage = 0;
    } else if (v === '') {
      updates.mileage = 0;
    } else {
      const mileage = Number(v);
      if (!Number.isInteger(mileage) || mileage < 0) {
        errors.push('mileage must be a non-negative integer');
      } else {
        updates.mileage = mileage;
      }
    }
  }

  if ('price' in b) {
    const v = b.price;
    if (v === null || v === undefined) {
      updates.price = 0;
    } else if (v === '') {
      updates.price = 0;
    } else {
      const price = Number(v);
      if (!Number.isInteger(price) || price < 0) {
        errors.push('price must be a non-negative integer (cents)');
      } else {
        updates.price = price;
      }
    }
  }

  if ('trim' in b) {
    const trim = b.trim == null ? '' : String(b.trim).trim();
    updates.trim = trim || null;
  }

  if ('body_type' in b) {
    const v = b.body_type == null ? '' : String(b.body_type).trim();
    updates.body_type = v || null;
  }

  if ('transmission' in b) {
    const v = b.transmission == null ? '' : String(b.transmission).trim();
    updates.transmission = v || null;
  }

  if ('fuel_type' in b) {
    const v = b.fuel_type == null ? '' : String(b.fuel_type).trim();
    updates.fuel_type = v || null;
  }

  if ('exterior_color' in b) {
    const v = b.exterior_color == null ? '' : String(b.exterior_color).trim();
    updates.exterior_color = v || null;
  }

  if ('interior_color' in b) {
    const v = b.interior_color == null ? '' : String(b.interior_color).trim();
    updates.interior_color = v || null;
  }

  // Drive type: one of the four standard codes (any case), or empty to clear.
  if ('drive_type' in b) {
    const v = String(b.drive_type == null ? '' : b.drive_type).trim().toUpperCase();
    if (!v) updates.drive_type = null;
    else if (DRIVE_TYPES.indexOf(v) === -1) errors.push('drive_type must be one of ' + DRIVE_TYPES.join(', '));
    else updates.drive_type = v;
  }

  // Engine: short free text such as "1.6L 4 Cyl" (DB column engine_spec).
  if ('engine' in b) {
    const v = String(b.engine == null ? '' : b.engine).replace(/\s+/g, ' ').trim();
    if (v.length > ENGINE_MAX) errors.push('engine must be ' + ENGINE_MAX + ' characters or fewer');
    else updates.engine_spec = v || null;
  }

  // Purchase date: when the dealership acquired the car (YYYY-MM-DD). Dealer-only, never shown publicly;
  // insights use it for days in stock. Empty clears it.
  if ('purchase_date' in b) {
    const v = String(b.purchase_date == null ? '' : b.purchase_date).trim();
    if (!v) updates.purchase_date = null;
    else {
      const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
      const t = m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : NaN;
      const valid = m && !isNaN(t) && new Date(t).toISOString().slice(0, 10) === v;
      if (!valid) errors.push('purchase_date must be a date (YYYY-MM-DD)');
      else if (t > Date.now() + 24 * 60 * 60 * 1000) errors.push('purchase_date cannot be in the future');
      else if (Number(m[1]) < 1990) errors.push('purchase_date looks too old');
      else updates.purchase_date = v;
    }
  }

  if ('description' in b) {
    const v = b.description == null ? '' : String(b.description).trim();
    updates.description = v || null;
  }

  // Condition: 'new' | 'used' (DB column car_condition). Not part of any trust factor, so changing it
  // clears no verifications.
  if ('condition' in b) {
    const v = String(b.condition == null ? '' : b.condition).trim().toLowerCase();
    if (v !== 'new' && v !== 'used') errors.push('condition must be new or used');
    else updates.car_condition = v;
  }

  return { updates: updates, errors: errors };
}

/** Strict validation for POST /api/vehicles/:id/publish. */
function validateForPublish(vehicle, photoCount) {
  const missing = [];

  if (!String(vehicle.make || '').trim()) missing.push('make');
  if (!String(vehicle.model || '').trim()) missing.push('model');

  const year = Number(vehicle.year);
  if (!year || isNaN(year) || year < 1900 || year > currentYear() + 1) {
    missing.push('year');
  }

  // New cars may have 0 km; used cars need a mileage.
  const mileage = Number(vehicle.mileage);
  const isNew = vehicle.car_condition === 'new';
  if (!Number.isInteger(mileage) || mileage < 0 || (!isNew && mileage === 0)) {
    missing.push('mileage');
  }

  const price = Number(vehicle.price);
  if (!Number.isInteger(price) || price <= 0) {
    missing.push('price');
  }

  if (!photoCount || photoCount < 1) {
    missing.push('photos');
  }

  if (missing.length === 0) {
    return null;
  }

  return {
    error: 'Cannot publish',
    missing: missing
  };
}

module.exports = {
  DRIVE_TYPES,
  applyDraftPatchFromBody,
  validateForPublish,
  currentYear,
};
