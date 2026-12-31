-- ============================================================================
-- ai_anpr_system - PostgreSQL Schema & Stored Procedures
-- Target DB: anpr_system
-- ============================================================================

-- 1. Tables
CREATE TABLE IF NOT EXISTS detected_plates (
    id SERIAL PRIMARY KEY,
    plate_number VARCHAR(32) NOT NULL,
    confidence DOUBLE PRECISION NOT NULL,
    camera_source VARCHAR(100) NOT NULL DEFAULT 'web',
    input_type VARCHAR(20) NOT NULL DEFAULT 'image'
        CHECK (input_type IN ('image', 'video', 'camera', 'handwritten')),
    is_flagged BOOLEAN NOT NULL DEFAULT FALSE,
    guardrail_status VARCHAR(30) NOT NULL DEFAULT 'PASSED',
    detected_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_detected_plates_plate_number
    ON detected_plates (plate_number);
CREATE INDEX IF NOT EXISTS idx_detected_plates_detected_at
    ON detected_plates (detected_at DESC);
CREATE INDEX IF NOT EXISTS idx_detected_plates_input_type
    ON detected_plates (input_type);

CREATE TABLE IF NOT EXISTS model_configs (
    id SERIAL PRIMARY KEY,
    config_name VARCHAR(100) UNIQUE NOT NULL,
    model_path TEXT NOT NULL,
    base_model_path TEXT NOT NULL DEFAULT '../ml_pipeline/weights/base_plate_detector.pt',
    ocr_engine VARCHAR(50) NOT NULL DEFAULT 'easyocr',
    deployment_target VARCHAR(20) NOT NULL DEFAULT 'local',
    export_format VARCHAR(20) NOT NULL DEFAULT 'onnx',
    cloud_endpoint TEXT NOT NULL DEFAULT '',
    local_llm_enabled BOOLEAN NOT NULL DEFAULT FALSE,
    local_llm_model_name VARCHAR(100) NOT NULL DEFAULT '',
    local_llm_endpoint TEXT NOT NULL DEFAULT 'http://localhost:11434',
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE model_configs
    ADD COLUMN IF NOT EXISTS base_model_path TEXT NOT NULL DEFAULT '../ml_pipeline/weights/base_plate_detector.pt';
ALTER TABLE model_configs
    ADD COLUMN IF NOT EXISTS deployment_target VARCHAR(20) NOT NULL DEFAULT 'local';
ALTER TABLE model_configs
    ADD COLUMN IF NOT EXISTS export_format VARCHAR(20) NOT NULL DEFAULT 'onnx';
ALTER TABLE model_configs
    ADD COLUMN IF NOT EXISTS cloud_endpoint TEXT NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS hyperparameters (
    id SERIAL PRIMARY KEY,
    conf_threshold DOUBLE PRECISION NOT NULL DEFAULT 0.45,
    iou_threshold DOUBLE PRECISION NOT NULL DEFAULT 0.45,
    imgsz INT NOT NULL DEFAULT 640,
    frame_skip INT NOT NULL DEFAULT 5,
    dedupe_window_sec INT NOT NULL DEFAULT 10,
    ocr_min_confidence DOUBLE PRECISION NOT NULL DEFAULT 0.35,
    max_detections INT NOT NULL DEFAULT 5,
    rotation_correction BOOLEAN NOT NULL DEFAULT TRUE,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS guardrails (
    id SERIAL PRIMARY KEY,
    min_plate_length INT NOT NULL DEFAULT 4,
    max_plate_length INT NOT NULL DEFAULT 13,
    allowed_regex TEXT NOT NULL DEFAULT '^[A-Z0-9]+$',
    indian_plate_strict_mode BOOLEAN NOT NULL DEFAULT FALSE,
    block_duplicate_within_sec INT NOT NULL DEFAULT 10,
    max_upload_size_mb INT NOT NULL DEFAULT 50,
    auto_flag_low_conf_below DOUBLE PRECISION NOT NULL DEFAULT 0.55,
    rate_limit_per_min INT NOT NULL DEFAULT 120,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS audit_logs (
    id SERIAL PRIMARY KEY,
    action VARCHAR(100) NOT NULL,
    details JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at
    ON audit_logs (created_at DESC);

CREATE TABLE IF NOT EXISTS admin_users (
    id SERIAL PRIMARY KEY,
    mobile_number VARCHAR(20) UNIQUE NOT NULL,
    full_name VARCHAR(100) NOT NULL DEFAULT 'System Admin',
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS admin_otps (
    id SERIAL PRIMARY KEY,
    mobile_number VARCHAR(20) NOT NULL,
    otp_hash VARCHAR(128) NOT NULL,
    attempts INT NOT NULL DEFAULT 0,
    is_used BOOLEAN NOT NULL DEFAULT FALSE,
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_admin_otps_mobile_created
    ON admin_otps (mobile_number, created_at DESC);

CREATE TABLE IF NOT EXISTS admin_sessions (
    id SERIAL PRIMARY KEY,
    admin_id INT NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
    session_token VARCHAR(128) UNIQUE NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_admin_sessions_token
    ON admin_sessions (session_token);

-- ============================================================================
-- 2. Seed Default Rows (Idempotent)
-- ============================================================================
INSERT INTO admin_users (mobile_number, full_name, is_active)
SELECT '9876543210', 'Primary ANPR Admin', TRUE
WHERE NOT EXISTS (SELECT 1 FROM admin_users WHERE mobile_number = '9876543210');

INSERT INTO admin_users (mobile_number, full_name, is_active)
SELECT '9876501234', 'Shift Gate Supervisor', TRUE
WHERE NOT EXISTS (SELECT 1 FROM admin_users WHERE mobile_number = '9876501234');

INSERT INTO model_configs (
    config_name, model_path, base_model_path, ocr_engine,
    deployment_target, export_format, cloud_endpoint,
    local_llm_enabled, local_llm_model_name, local_llm_endpoint, is_active
)
SELECT
    'default_indian_anpr_onnx',
    '../ml_pipeline/weights/plate_detector.onnx',
    '../ml_pipeline/weights/base_plate_detector.pt',
    'easyocr',
    'local',
    'onnx',
    '',
    FALSE,
    '',
    'http://localhost:11434',
    TRUE
WHERE NOT EXISTS (SELECT 1 FROM model_configs WHERE is_active = TRUE);

INSERT INTO hyperparameters (
    conf_threshold, iou_threshold, imgsz, frame_skip,
    dedupe_window_sec, ocr_min_confidence, max_detections, rotation_correction
)
SELECT 0.45, 0.45, 640, 5, 10, 0.35, 5, TRUE
WHERE NOT EXISTS (SELECT 1 FROM hyperparameters);

INSERT INTO guardrails (
    min_plate_length, max_plate_length, allowed_regex, indian_plate_strict_mode,
    block_duplicate_within_sec, max_upload_size_mb, auto_flag_low_conf_below, rate_limit_per_min
)
SELECT 4, 13, '^[A-Z0-9]+$', FALSE, 10, 50, 0.55, 120
WHERE NOT EXISTS (SELECT 1 FROM guardrails);

-- ============================================================================
-- 3. Stored Procedures / Functions (All CRUD & Analytics)
-- ============================================================================

CREATE OR REPLACE FUNCTION sp_log_audit(
    p_action VARCHAR(100),
    p_details JSONB DEFAULT '{}'::jsonb
)
RETURNS TABLE (
    id INT,
    action VARCHAR(100),
    details JSONB,
    created_at TIMESTAMPTZ
)
LANGUAGE plpgsql
AS $$
BEGIN
    RETURN QUERY
    INSERT INTO audit_logs (action, details)
    VALUES (p_action, COALESCE(p_details, '{}'::jsonb))
    RETURNING audit_logs.id, audit_logs.action, audit_logs.details, audit_logs.created_at;
END;
$$;

CREATE OR REPLACE FUNCTION sp_get_audit_logs(
    p_limit INT DEFAULT 50,
    p_offset INT DEFAULT 0
)
RETURNS TABLE (
    id INT,
    action VARCHAR(100),
    details JSONB,
    created_at TIMESTAMPTZ,
    total_count BIGINT
)
LANGUAGE plpgsql
AS $$
BEGIN
    RETURN QUERY
    SELECT
        a.id,
        a.action,
        a.details,
        a.created_at,
        COUNT(*) OVER() AS total_count
    FROM audit_logs a
    ORDER BY a.created_at DESC, a.id DESC
    LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 50), 200))
    OFFSET GREATEST(0, COALESCE(p_offset, 0));
END;
$$;

CREATE OR REPLACE FUNCTION sp_insert_detected_plate(
    p_plate_number VARCHAR(32),
    p_confidence DOUBLE PRECISION,
    p_camera_source VARCHAR(100) DEFAULT 'web',
    p_input_type VARCHAR(20) DEFAULT 'image',
    p_is_flagged BOOLEAN DEFAULT FALSE,
    p_guardrail_status VARCHAR(30) DEFAULT 'PASSED'
)
RETURNS TABLE (
    id INT,
    plate_number VARCHAR(32),
    confidence DOUBLE PRECISION,
    camera_source VARCHAR(100),
    input_type VARCHAR(20),
    is_flagged BOOLEAN,
    guardrail_status VARCHAR(30),
    detected_at TIMESTAMPTZ
)
LANGUAGE plpgsql
AS $$
BEGIN
    RETURN QUERY
    INSERT INTO detected_plates (
        plate_number, confidence, camera_source, input_type, is_flagged, guardrail_status
    )
    VALUES (
        UPPER(TRIM(p_plate_number)),
        p_confidence,
        COALESCE(NULLIF(TRIM(p_camera_source), ''), 'web'),
        COALESCE(NULLIF(TRIM(p_input_type), ''), 'image'),
        COALESCE(p_is_flagged, FALSE),
        COALESCE(NULLIF(TRIM(p_guardrail_status), ''), 'PASSED')
    )
    RETURNING
        detected_plates.id,
        detected_plates.plate_number,
        detected_plates.confidence,
        detected_plates.camera_source,
        detected_plates.input_type,
        detected_plates.is_flagged,
        detected_plates.guardrail_status,
        detected_plates.detected_at;
END;
$$;

CREATE OR REPLACE FUNCTION sp_check_recent_duplicate(
    p_plate_number VARCHAR(32),
    p_window_sec INT DEFAULT 10
)
RETURNS BOOLEAN
LANGUAGE plpgsql
AS $$
DECLARE
    v_exists BOOLEAN;
BEGIN
    IF COALESCE(p_window_sec, 0) <= 0 THEN
        RETURN FALSE;
    END IF;

    SELECT EXISTS (
        SELECT 1
        FROM detected_plates dp
        WHERE dp.plate_number = UPPER(TRIM(p_plate_number))
          AND dp.detected_at >= NOW() - make_interval(secs => p_window_sec)
    ) INTO v_exists;

    RETURN v_exists;
END;
$$;

DROP FUNCTION IF EXISTS sp_get_plates(VARCHAR, VARCHAR, INT, INT);

CREATE OR REPLACE FUNCTION sp_get_plates(
    p_search VARCHAR(100) DEFAULT NULL,
    p_input_type VARCHAR(20) DEFAULT NULL,
    p_limit INT DEFAULT 50,
    p_offset INT DEFAULT 0,
    p_guardrail_status VARCHAR(30) DEFAULT NULL
)
RETURNS TABLE (
    id INT,
    plate_number VARCHAR(32),
    confidence DOUBLE PRECISION,
    camera_source VARCHAR(100),
    input_type VARCHAR(20),
    is_flagged BOOLEAN,
    guardrail_status VARCHAR(30),
    detected_at TIMESTAMPTZ,
    total_count BIGINT
)
LANGUAGE plpgsql
AS $$
BEGIN
    RETURN QUERY
    SELECT
        dp.id,
        dp.plate_number,
        dp.confidence,
        dp.camera_source,
        dp.input_type,
        dp.is_flagged,
        dp.guardrail_status,
        dp.detected_at,
        COUNT(*) OVER() AS total_count
    FROM detected_plates dp
    WHERE (p_search IS NULL OR TRIM(p_search) = ''
           OR dp.plate_number ILIKE '%' || TRIM(p_search) || '%'
           OR dp.camera_source ILIKE '%' || TRIM(p_search) || '%')
      AND (p_input_type IS NULL OR TRIM(p_input_type) = '' OR dp.input_type = TRIM(p_input_type))
      AND (
           p_guardrail_status IS NULL
           OR TRIM(p_guardrail_status) = ''
           OR (UPPER(TRIM(p_guardrail_status)) = 'FLAGGED' AND (dp.is_flagged = TRUE OR dp.guardrail_status ILIKE 'FLAGGED%'))
           OR UPPER(dp.guardrail_status) = UPPER(TRIM(p_guardrail_status))
      )
    ORDER BY dp.detected_at DESC, dp.id DESC
    LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 50), 200))
    OFFSET GREATEST(0, COALESCE(p_offset, 0));
END;
$$;

CREATE OR REPLACE FUNCTION sp_delete_plate(p_plate_id INT)
RETURNS BOOLEAN
LANGUAGE plpgsql
AS $$
DECLARE
    v_deleted_plate VARCHAR(32);
BEGIN
    DELETE FROM detected_plates
    WHERE detected_plates.id = p_plate_id
    RETURNING detected_plates.plate_number INTO v_deleted_plate;

    IF v_deleted_plate IS NOT NULL THEN
        PERFORM sp_log_audit(
            'DELETE_PLATE',
            jsonb_build_object('plate_id', p_plate_id, 'plate_number', v_deleted_plate)
        );
        RETURN TRUE;
    END IF;

    RETURN FALSE;
END;
$$;

DROP FUNCTION IF EXISTS sp_get_active_model_config();
CREATE OR REPLACE FUNCTION sp_get_active_model_config()
RETURNS TABLE (
    id INT,
    config_name VARCHAR(100),
    model_path TEXT,
    base_model_path TEXT,
    ocr_engine VARCHAR(50),
    deployment_target VARCHAR(20),
    export_format VARCHAR(20),
    cloud_endpoint TEXT,
    local_llm_enabled BOOLEAN,
    local_llm_model_name VARCHAR(100),
    local_llm_endpoint TEXT,
    is_active BOOLEAN,
    updated_at TIMESTAMPTZ
)
LANGUAGE plpgsql
AS $$
BEGIN
    RETURN QUERY
    SELECT
        mc.id,
        mc.config_name,
        mc.model_path,
        mc.base_model_path,
        mc.ocr_engine,
        mc.deployment_target,
        mc.export_format,
        mc.cloud_endpoint,
        mc.local_llm_enabled,
        mc.local_llm_model_name,
        mc.local_llm_endpoint,
        mc.is_active,
        mc.updated_at
    FROM model_configs mc
    WHERE mc.is_active = TRUE
    ORDER BY mc.updated_at DESC, mc.id DESC
    LIMIT 1;
END;
$$;

DROP FUNCTION IF EXISTS sp_update_model_config(VARCHAR, TEXT, VARCHAR, BOOLEAN, VARCHAR, TEXT);
DROP FUNCTION IF EXISTS sp_update_model_config(VARCHAR, TEXT, TEXT, VARCHAR, VARCHAR, VARCHAR, TEXT, BOOLEAN, VARCHAR, TEXT);
CREATE OR REPLACE FUNCTION sp_update_model_config(
    p_config_name VARCHAR(100),
    p_model_path TEXT,
    p_base_model_path TEXT,
    p_ocr_engine VARCHAR(50),
    p_deployment_target VARCHAR(20),
    p_export_format VARCHAR(20),
    p_cloud_endpoint TEXT,
    p_local_llm_enabled BOOLEAN,
    p_local_llm_model_name VARCHAR(100),
    p_local_llm_endpoint TEXT
)
RETURNS TABLE (
    id INT,
    config_name VARCHAR(100),
    model_path TEXT,
    base_model_path TEXT,
    ocr_engine VARCHAR(50),
    deployment_target VARCHAR(20),
    export_format VARCHAR(20),
    cloud_endpoint TEXT,
    local_llm_enabled BOOLEAN,
    local_llm_model_name VARCHAR(100),
    local_llm_endpoint TEXT,
    is_active BOOLEAN,
    updated_at TIMESTAMPTZ
)
LANGUAGE plpgsql
AS $$
#variable_conflict use_column
DECLARE
    v_id INT;
BEGIN
    UPDATE model_configs mc_upd SET is_active = FALSE WHERE mc_upd.is_active = TRUE;

    INSERT INTO model_configs (
        config_name, model_path, base_model_path, ocr_engine,
        deployment_target, export_format, cloud_endpoint,
        local_llm_enabled, local_llm_model_name, local_llm_endpoint,
        is_active, updated_at
    )
    VALUES (
        COALESCE(NULLIF(TRIM(p_config_name), ''), 'default_indian_anpr_onnx'),
        TRIM(p_model_path),
        COALESCE(NULLIF(TRIM(p_base_model_path), ''), '../ml_pipeline/weights/base_plate_detector.pt'),
        COALESCE(NULLIF(TRIM(p_ocr_engine), ''), 'easyocr'),
        COALESCE(NULLIF(TRIM(p_deployment_target), ''), 'local'),
        COALESCE(NULLIF(TRIM(p_export_format), ''), 'onnx'),
        COALESCE(TRIM(p_cloud_endpoint), ''),
        COALESCE(p_local_llm_enabled, FALSE),
        COALESCE(TRIM(p_local_llm_model_name), ''),
        COALESCE(NULLIF(TRIM(p_local_llm_endpoint), ''), 'http://localhost:11434'),
        TRUE,
        NOW()
    )
    ON CONFLICT (config_name) DO UPDATE SET
        model_path = EXCLUDED.model_path,
        base_model_path = EXCLUDED.base_model_path,
        ocr_engine = EXCLUDED.ocr_engine,
        deployment_target = EXCLUDED.deployment_target,
        export_format = EXCLUDED.export_format,
        cloud_endpoint = EXCLUDED.cloud_endpoint,
        local_llm_enabled = EXCLUDED.local_llm_enabled,
        local_llm_model_name = EXCLUDED.local_llm_model_name,
        local_llm_endpoint = EXCLUDED.local_llm_endpoint,
        is_active = TRUE,
        updated_at = NOW()
    RETURNING model_configs.id INTO v_id;

    PERFORM sp_log_audit(
        'UPDATE_MODEL_CONFIG',
        jsonb_build_object(
            'config_name', p_config_name,
            'model_path', p_model_path,
            'base_model_path', p_base_model_path,
            'ocr_engine', p_ocr_engine,
            'deployment_target', p_deployment_target,
            'export_format', p_export_format,
            'cloud_endpoint', p_cloud_endpoint,
            'local_llm_enabled', p_local_llm_enabled,
            'local_llm_model_name', p_local_llm_model_name
        )
    );

    RETURN QUERY
    SELECT
        mc.id, mc.config_name, mc.model_path, mc.base_model_path, mc.ocr_engine,
        mc.deployment_target, mc.export_format, mc.cloud_endpoint,
        mc.local_llm_enabled, mc.local_llm_model_name, mc.local_llm_endpoint,
        mc.is_active, mc.updated_at
    FROM model_configs mc
    WHERE mc.id = v_id;
END;
$$;

CREATE OR REPLACE FUNCTION sp_get_hyperparameters()
RETURNS TABLE (
    id INT,
    conf_threshold DOUBLE PRECISION,
    iou_threshold DOUBLE PRECISION,
    imgsz INT,
    frame_skip INT,
    dedupe_window_sec INT,
    ocr_min_confidence DOUBLE PRECISION,
    max_detections INT,
    rotation_correction BOOLEAN,
    updated_at TIMESTAMPTZ
)
LANGUAGE plpgsql
AS $$
BEGIN
    RETURN QUERY
    SELECT
        h.id, h.conf_threshold, h.iou_threshold, h.imgsz, h.frame_skip,
        h.dedupe_window_sec, h.ocr_min_confidence, h.max_detections,
        h.rotation_correction, h.updated_at
    FROM hyperparameters h
    ORDER BY h.id ASC
    LIMIT 1;
END;
$$;

CREATE OR REPLACE FUNCTION sp_update_hyperparameters(
    p_conf_threshold DOUBLE PRECISION,
    p_iou_threshold DOUBLE PRECISION,
    p_imgsz INT,
    p_frame_skip INT,
    p_dedupe_window_sec INT,
    p_ocr_min_confidence DOUBLE PRECISION,
    p_max_detections INT,
    p_rotation_correction BOOLEAN
)
RETURNS TABLE (
    id INT,
    conf_threshold DOUBLE PRECISION,
    iou_threshold DOUBLE PRECISION,
    imgsz INT,
    frame_skip INT,
    dedupe_window_sec INT,
    ocr_min_confidence DOUBLE PRECISION,
    max_detections INT,
    rotation_correction BOOLEAN,
    updated_at TIMESTAMPTZ
)
LANGUAGE plpgsql
AS $$
DECLARE
    v_id INT;
BEGIN
    SELECT h.id INTO v_id FROM hyperparameters h ORDER BY h.id ASC LIMIT 1;

    IF v_id IS NULL THEN
        INSERT INTO hyperparameters (
            conf_threshold, iou_threshold, imgsz, frame_skip,
            dedupe_window_sec, ocr_min_confidence, max_detections, rotation_correction, updated_at
        )
        VALUES (
            p_conf_threshold, p_iou_threshold, p_imgsz, p_frame_skip,
            p_dedupe_window_sec, p_ocr_min_confidence, p_max_detections, p_rotation_correction, NOW()
        )
        RETURNING hyperparameters.id INTO v_id;
    ELSE
        UPDATE hyperparameters SET
            conf_threshold = p_conf_threshold,
            iou_threshold = p_iou_threshold,
            imgsz = p_imgsz,
            frame_skip = p_frame_skip,
            dedupe_window_sec = p_dedupe_window_sec,
            ocr_min_confidence = p_ocr_min_confidence,
            max_detections = p_max_detections,
            rotation_correction = p_rotation_correction,
            updated_at = NOW()
        WHERE hyperparameters.id = v_id;
    END IF;

    PERFORM sp_log_audit(
        'UPDATE_HYPERPARAMETERS',
        jsonb_build_object(
            'conf_threshold', p_conf_threshold,
            'iou_threshold', p_iou_threshold,
            'imgsz', p_imgsz,
            'frame_skip', p_frame_skip,
            'dedupe_window_sec', p_dedupe_window_sec,
            'ocr_min_confidence', p_ocr_min_confidence,
            'max_detections', p_max_detections,
            'rotation_correction', p_rotation_correction
        )
    );

    RETURN QUERY
    SELECT
        h.id, h.conf_threshold, h.iou_threshold, h.imgsz, h.frame_skip,
        h.dedupe_window_sec, h.ocr_min_confidence, h.max_detections,
        h.rotation_correction, h.updated_at
    FROM hyperparameters h
    WHERE h.id = v_id;
END;
$$;

CREATE OR REPLACE FUNCTION sp_get_guardrails()
RETURNS TABLE (
    id INT,
    min_plate_length INT,
    max_plate_length INT,
    allowed_regex TEXT,
    indian_plate_strict_mode BOOLEAN,
    block_duplicate_within_sec INT,
    max_upload_size_mb INT,
    auto_flag_low_conf_below DOUBLE PRECISION,
    rate_limit_per_min INT,
    updated_at TIMESTAMPTZ
)
LANGUAGE plpgsql
AS $$
BEGIN
    RETURN QUERY
    SELECT
        g.id, g.min_plate_length, g.max_plate_length, g.allowed_regex,
        g.indian_plate_strict_mode, g.block_duplicate_within_sec,
        g.max_upload_size_mb, g.auto_flag_low_conf_below,
        g.rate_limit_per_min, g.updated_at
    FROM guardrails g
    ORDER BY g.id ASC
    LIMIT 1;
END;
$$;

CREATE OR REPLACE FUNCTION sp_update_guardrails(
    p_min_plate_length INT,
    p_max_plate_length INT,
    p_allowed_regex TEXT,
    p_indian_plate_strict_mode BOOLEAN,
    p_block_duplicate_within_sec INT,
    p_max_upload_size_mb INT,
    p_auto_flag_low_conf_below DOUBLE PRECISION,
    p_rate_limit_per_min INT
)
RETURNS TABLE (
    id INT,
    min_plate_length INT,
    max_plate_length INT,
    allowed_regex TEXT,
    indian_plate_strict_mode BOOLEAN,
    block_duplicate_within_sec INT,
    max_upload_size_mb INT,
    auto_flag_low_conf_below DOUBLE PRECISION,
    rate_limit_per_min INT,
    updated_at TIMESTAMPTZ
)
LANGUAGE plpgsql
AS $$
DECLARE
    v_id INT;
BEGIN
    SELECT g.id INTO v_id FROM guardrails g ORDER BY g.id ASC LIMIT 1;

    IF v_id IS NULL THEN
        INSERT INTO guardrails (
            min_plate_length, max_plate_length, allowed_regex, indian_plate_strict_mode,
            block_duplicate_within_sec, max_upload_size_mb, auto_flag_low_conf_below,
            rate_limit_per_min, updated_at
        )
        VALUES (
            p_min_plate_length, p_max_plate_length, p_allowed_regex, p_indian_plate_strict_mode,
            p_block_duplicate_within_sec, p_max_upload_size_mb, p_auto_flag_low_conf_below,
            p_rate_limit_per_min, NOW()
        )
        RETURNING guardrails.id INTO v_id;
    ELSE
        UPDATE guardrails SET
            min_plate_length = p_min_plate_length,
            max_plate_length = p_max_plate_length,
            allowed_regex = p_allowed_regex,
            indian_plate_strict_mode = p_indian_plate_strict_mode,
            block_duplicate_within_sec = p_block_duplicate_within_sec,
            max_upload_size_mb = p_max_upload_size_mb,
            auto_flag_low_conf_below = p_auto_flag_low_conf_below,
            rate_limit_per_min = p_rate_limit_per_min,
            updated_at = NOW()
        WHERE guardrails.id = v_id;
    END IF;

    PERFORM sp_log_audit(
        'UPDATE_GUARDRAILS',
        jsonb_build_object(
            'min_plate_length', p_min_plate_length,
            'max_plate_length', p_max_plate_length,
            'allowed_regex', p_allowed_regex,
            'indian_plate_strict_mode', p_indian_plate_strict_mode,
            'block_duplicate_within_sec', p_block_duplicate_within_sec,
            'max_upload_size_mb', p_max_upload_size_mb,
            'auto_flag_low_conf_below', p_auto_flag_low_conf_below,
            'rate_limit_per_min', p_rate_limit_per_min
        )
    );

    RETURN QUERY
    SELECT
        g.id, g.min_plate_length, g.max_plate_length, g.allowed_regex,
        g.indian_plate_strict_mode, g.block_duplicate_within_sec,
        g.max_upload_size_mb, g.auto_flag_low_conf_below,
        g.rate_limit_per_min, g.updated_at
    FROM guardrails g
    WHERE g.id = v_id;
END;
$$;

CREATE OR REPLACE FUNCTION sp_get_dashboard_stats()
RETURNS TABLE (
    total_detections BIGINT,
    flagged_detections BIGINT,
    detections_today BIGINT,
    avg_confidence DOUBLE PRECISION,
    unique_plates BIGINT,
    breakdown_by_type JSONB
)
LANGUAGE plpgsql
AS $$
BEGIN
    RETURN QUERY
    WITH stats AS (
        SELECT
            COUNT(*)::BIGINT AS total_detections,
            COUNT(*) FILTER (WHERE is_flagged = TRUE)::BIGINT AS flagged_detections,
            COUNT(*) FILTER (WHERE detected_at >= date_trunc('day', NOW()))::BIGINT AS detections_today,
            COALESCE(AVG(confidence), 0.0)::DOUBLE PRECISION AS avg_confidence,
            COUNT(DISTINCT plate_number)::BIGINT AS unique_plates
        FROM detected_plates
    ),
    by_type AS (
        SELECT COALESCE(
            jsonb_object_agg(input_type, cnt),
            '{}'::jsonb
        ) AS breakdown
        FROM (
            SELECT dp.input_type, COUNT(*)::BIGINT AS cnt
            FROM detected_plates dp
            GROUP BY dp.input_type
        ) t
    )
    SELECT
        s.total_detections,
        s.flagged_detections,
        s.detections_today,
        s.avg_confidence,
        s.unique_plates,
        bt.breakdown
    FROM stats s CROSS JOIN by_type bt;
END;
$$;

-- ============================================================================
-- 4. Admin Mobile + OTP Auth Stored Procedures
-- ============================================================================

CREATE OR REPLACE FUNCTION sp_get_admin_by_mobile(p_mobile_number VARCHAR(20))
RETURNS TABLE (
    id INT,
    mobile_number VARCHAR(20),
    full_name VARCHAR(100),
    is_active BOOLEAN,
    created_at TIMESTAMPTZ
)
LANGUAGE plpgsql
AS $$
BEGIN
    RETURN QUERY
    SELECT a.id, a.mobile_number, a.full_name, a.is_active, a.created_at
    FROM admin_users a
    WHERE a.mobile_number = TRIM(p_mobile_number)
      AND a.is_active = TRUE
    LIMIT 1;
END;
$$;

CREATE OR REPLACE FUNCTION sp_create_admin_otp(
    p_mobile_number VARCHAR(20),
    p_otp_hash VARCHAR(128),
    p_ttl_sec INT DEFAULT 300
)
RETURNS TABLE (
    otp_id INT,
    expires_at TIMESTAMPTZ
)
LANGUAGE plpgsql
AS $$
DECLARE
    v_exp TIMESTAMPTZ;
    v_id INT;
BEGIN
    UPDATE admin_otps
    SET is_used = TRUE
    WHERE admin_otps.mobile_number = TRIM(p_mobile_number)
      AND admin_otps.is_used = FALSE;

    v_exp := NOW() + make_interval(secs => GREATEST(60, COALESCE(p_ttl_sec, 300)));

    INSERT INTO admin_otps (mobile_number, otp_hash, expires_at)
    VALUES (TRIM(p_mobile_number), p_otp_hash, v_exp)
    RETURNING admin_otps.id INTO v_id;

    PERFORM sp_log_audit(
        'ADMIN_OTP_REQUESTED',
        jsonb_build_object('mobile_number', TRIM(p_mobile_number))
    );

    RETURN QUERY SELECT v_id, v_exp;
END;
$$;

CREATE OR REPLACE FUNCTION sp_verify_admin_otp(
    p_mobile_number VARCHAR(20),
    p_otp_hash VARCHAR(128),
    p_session_token VARCHAR(128),
    p_session_ttl_hours INT DEFAULT 24
)
RETURNS TABLE (
    success BOOLEAN,
    message TEXT,
    admin_id INT,
    mobile_number VARCHAR(20),
    full_name VARCHAR(100),
    session_token VARCHAR(128),
    expires_at TIMESTAMPTZ
)
LANGUAGE plpgsql
AS $$
DECLARE
    v_admin RECORD;
    v_otp RECORD;
    v_sess_exp TIMESTAMPTZ;
BEGIN
    SELECT a.id, a.mobile_number, a.full_name
    INTO v_admin
    FROM admin_users a
    WHERE a.mobile_number = TRIM(p_mobile_number)
      AND a.is_active = TRUE
    LIMIT 1;

    IF v_admin IS NULL THEN
        RETURN QUERY SELECT FALSE, 'Admin mobile number not registered or inactive.', NULL::INT, NULL::VARCHAR(20), NULL::VARCHAR(100), NULL::VARCHAR(128), NULL::TIMESTAMPTZ;
        RETURN;
    END IF;

    SELECT o.id, o.otp_hash, o.attempts, o.expires_at
    INTO v_otp
    FROM admin_otps o
    WHERE o.mobile_number = v_admin.mobile_number
      AND o.is_used = FALSE
    ORDER BY o.created_at DESC, o.id DESC
    LIMIT 1;

    IF v_otp IS NULL THEN
        RETURN QUERY SELECT FALSE, 'No active OTP found. Please request a new OTP.', NULL::INT, NULL::VARCHAR(20), NULL::VARCHAR(100), NULL::VARCHAR(128), NULL::TIMESTAMPTZ;
        RETURN;
    END IF;

    IF v_otp.expires_at < NOW() THEN
        UPDATE admin_otps SET is_used = TRUE WHERE admin_otps.id = v_otp.id;
        RETURN QUERY SELECT FALSE, 'OTP expired. Please request a new OTP.', NULL::INT, NULL::VARCHAR(20), NULL::VARCHAR(100), NULL::VARCHAR(128), NULL::TIMESTAMPTZ;
        RETURN;
    END IF;

    IF v_otp.attempts >= 5 THEN
        UPDATE admin_otps SET is_used = TRUE WHERE admin_otps.id = v_otp.id;
        RETURN QUERY SELECT FALSE, 'Too many invalid OTP attempts. Request a new OTP.', NULL::INT, NULL::VARCHAR(20), NULL::VARCHAR(100), NULL::VARCHAR(128), NULL::TIMESTAMPTZ;
        RETURN;
    END IF;

    IF v_otp.otp_hash <> p_otp_hash THEN
        UPDATE admin_otps SET attempts = attempts + 1 WHERE admin_otps.id = v_otp.id;
        PERFORM sp_log_audit(
            'ADMIN_LOGIN_FAILED',
            jsonb_build_object('mobile_number', v_admin.mobile_number, 'reason', 'invalid_otp')
        );
        RETURN QUERY SELECT FALSE, 'Invalid OTP code.', NULL::INT, NULL::VARCHAR(20), NULL::VARCHAR(100), NULL::VARCHAR(128), NULL::TIMESTAMPTZ;
        RETURN;
    END IF;

    UPDATE admin_otps SET is_used = TRUE WHERE admin_otps.id = v_otp.id;

    v_sess_exp := NOW() + make_interval(hours => GREATEST(1, COALESCE(p_session_ttl_hours, 24)));
    INSERT INTO admin_sessions (admin_id, session_token, expires_at)
    VALUES (v_admin.id, p_session_token, v_sess_exp);

    PERFORM sp_log_audit(
        'ADMIN_LOGIN_SUCCESS',
        jsonb_build_object('admin_id', v_admin.id, 'mobile_number', v_admin.mobile_number)
    );

    RETURN QUERY SELECT
        TRUE,
        'Login successful.',
        v_admin.id,
        v_admin.mobile_number,
        v_admin.full_name,
        p_session_token,
        v_sess_exp;
END;
$$;

CREATE OR REPLACE FUNCTION sp_validate_admin_session(p_session_token VARCHAR(128))
RETURNS TABLE (
    admin_id INT,
    mobile_number VARCHAR(20),
    full_name VARCHAR(100),
    expires_at TIMESTAMPTZ
)
LANGUAGE plpgsql
AS $$
BEGIN
    RETURN QUERY
    SELECT a.id, a.mobile_number, a.full_name, s.expires_at
    FROM admin_sessions s
    JOIN admin_users a ON a.id = s.admin_id
    WHERE s.session_token = p_session_token
      AND s.expires_at > NOW()
      AND a.is_active = TRUE
    LIMIT 1;
END;
$$;

CREATE OR REPLACE FUNCTION sp_revoke_admin_session(p_session_token VARCHAR(128))
RETURNS BOOLEAN
LANGUAGE plpgsql
AS $$
DECLARE
    v_admin_id INT;
BEGIN
    DELETE FROM admin_sessions
    WHERE admin_sessions.session_token = p_session_token
    RETURNING admin_sessions.admin_id INTO v_admin_id;

    IF v_admin_id IS NOT NULL THEN
        PERFORM sp_log_audit(
            'ADMIN_LOGOUT',
            jsonb_build_object('admin_id', v_admin_id)
        );
        RETURN TRUE;
    END IF;

    RETURN FALSE;
END;
$$;

CREATE OR REPLACE FUNCTION sp_upsert_admin_user(
    p_mobile_number VARCHAR(20),
    p_full_name VARCHAR(100) DEFAULT 'ANPR Admin'
)
RETURNS TABLE (
    id INT,
    mobile_number VARCHAR(20),
    full_name VARCHAR(100),
    is_active BOOLEAN,
    created_at TIMESTAMPTZ
)
LANGUAGE plpgsql
AS $$
DECLARE
    v_id INT;
BEGIN
    INSERT INTO admin_users (mobile_number, full_name, is_active)
    VALUES (TRIM(p_mobile_number), COALESCE(NULLIF(TRIM(p_full_name), ''), 'ANPR Admin'), TRUE)
    ON CONFLICT (mobile_number) DO UPDATE SET
        full_name = EXCLUDED.full_name,
        is_active = TRUE
    RETURNING admin_users.id INTO v_id;

    PERFORM sp_log_audit(
        'ADMIN_USER_UPSERTED',
        jsonb_build_object('mobile_number', TRIM(p_mobile_number), 'full_name', p_full_name)
    );

    RETURN QUERY
    SELECT a.id, a.mobile_number, a.full_name, a.is_active, a.created_at
    FROM admin_users a
    WHERE a.id = v_id;
END;
$$;
