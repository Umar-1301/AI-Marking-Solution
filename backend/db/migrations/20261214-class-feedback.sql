-- Cached class feedback: up to three class-wide points of improvement, stored
-- as JSON in class_feedback_text. Regenerated when the selected question or
-- any essay's improvements change.
-- The status columns record a generation in progress or a failed one, for the
-- marks it was for (class_feedback_pending_hash): starting one is a single
-- conditional UPDATE, so two tabs or two backend replicas never both call the
-- model (backend/src/db/index.js, lessonDb.claimClassFeedback).
IF OBJECT_ID(N'dbo.lessons', N'U') IS NULL
    THROW 50005, 'dbo.lessons is missing; apply the base schema first', 1;
GO
IF COL_LENGTH(N'dbo.lessons', N'class_feedback_hash') IS NULL
    ALTER TABLE dbo.lessons ADD class_feedback_hash NVARCHAR(64) NULL;
GO
IF COL_LENGTH(N'dbo.lessons', N'class_feedback_text') IS NULL
    ALTER TABLE dbo.lessons ADD class_feedback_text NVARCHAR(MAX) NULL;
GO
-- Was NVARCHAR(350) when it held one sentence; COL_LENGTH is -1 for MAX.
IF COL_LENGTH(N'dbo.lessons', N'class_feedback_text') <> -1
    ALTER TABLE dbo.lessons ALTER COLUMN class_feedback_text NVARCHAR(MAX) NULL;
GO
IF COL_LENGTH(N'dbo.lessons', N'class_feedback_at') IS NULL
    ALTER TABLE dbo.lessons ADD class_feedback_at DATETIME2(3) NULL;
GO
IF COL_LENGTH(N'dbo.lessons', N'class_feedback_status') IS NULL
    ALTER TABLE dbo.lessons ADD class_feedback_status NVARCHAR(16) NULL;
GO
IF COL_LENGTH(N'dbo.lessons', N'class_feedback_pending_hash') IS NULL
    ALTER TABLE dbo.lessons ADD class_feedback_pending_hash NVARCHAR(64) NULL;
GO
IF COL_LENGTH(N'dbo.lessons', N'class_feedback_status_at') IS NULL
    ALTER TABLE dbo.lessons ADD class_feedback_status_at DATETIME2(3) NULL;
GO
IF NOT EXISTS (SELECT 1 FROM sys.check_constraints WHERE name = N'CK_lessons_class_feedback_status')
    ALTER TABLE dbo.lessons ADD CONSTRAINT CK_lessons_class_feedback_status
        CHECK (class_feedback_status IS NULL OR class_feedback_status IN (N'generating', N'failed'));
GO
