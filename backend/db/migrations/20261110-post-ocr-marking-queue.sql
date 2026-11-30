-- Apply with the OCR worker stopped, or after its in-flight batch has drained.
-- Existing student marking jobs keep their legacy path (ocr_id remains NULL).
IF OBJECT_ID(N'dbo.marking_jobs', N'U') IS NULL OR OBJECT_ID(N'dbo.student_ocr', N'U') IS NULL
    THROW 50002, 'Apply the base student marking schema first', 1;
GO

IF COL_LENGTH('dbo.marking_jobs', 'ocr_id') IS NULL
    ALTER TABLE dbo.marking_jobs ADD ocr_id INT NULL;
GO
IF COL_LENGTH('dbo.marking_jobs', 'marking_attempt_count') IS NULL
    ALTER TABLE dbo.marking_jobs ADD marking_attempt_count INT NOT NULL
        CONSTRAINT DF_marking_jobs_marking_attempt_count DEFAULT (0);
GO
IF COL_LENGTH('dbo.marking_jobs', 'marking_dlq_pending') IS NULL
    ALTER TABLE dbo.marking_jobs ADD marking_dlq_pending BIT NOT NULL
        CONSTRAINT DF_marking_jobs_marking_dlq_pending DEFAULT (0);
GO
IF NOT EXISTS (SELECT 1 FROM sys.foreign_keys
               WHERE name = N'FK_marking_jobs_student_ocr'
                 AND parent_object_id = OBJECT_ID(N'dbo.marking_jobs'))
    ALTER TABLE dbo.marking_jobs ADD CONSTRAINT FK_marking_jobs_student_ocr
        FOREIGN KEY (ocr_id) REFERENCES dbo.student_ocr(id) ON DELETE SET NULL;
GO
IF NOT EXISTS (SELECT 1 FROM sys.indexes
               WHERE name = N'UX_marking_jobs_ocr_id'
                 AND object_id = OBJECT_ID(N'dbo.marking_jobs'))
    CREATE UNIQUE INDEX UX_marking_jobs_ocr_id
        ON dbo.marking_jobs (ocr_id) WHERE ocr_id IS NOT NULL;
GO

IF EXISTS (SELECT 1 FROM sys.check_constraints
           WHERE name = N'CK_marking_jobs_status'
             AND parent_object_id = OBJECT_ID(N'dbo.marking_jobs'))
    ALTER TABLE dbo.marking_jobs DROP CONSTRAINT CK_marking_jobs_status;
ALTER TABLE dbo.marking_jobs ADD CONSTRAINT CK_marking_jobs_status CHECK (
    status IN (N'queued', N'processing', N'marking_queued', N'marking', N'complete', N'failed')
);
GO
