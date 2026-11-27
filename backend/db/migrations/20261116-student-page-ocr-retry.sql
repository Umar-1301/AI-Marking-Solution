IF OBJECT_ID(N'dbo.marking_jobs', N'U') IS NULL
    THROW 50004, 'dbo.marking_jobs is missing; apply the base schema first', 1;
GO

IF OBJECT_ID(N'dbo.marking_ocr_pages', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.marking_ocr_pages (
        job_id UNIQUEIDENTIFIER NOT NULL REFERENCES dbo.marking_jobs(job_id) ON DELETE CASCADE,
        page_index INT NOT NULL,
        source_blob_name NVARCHAR(300) NOT NULL,
        status NVARCHAR(20) NOT NULL CONSTRAINT DF_marking_ocr_pages_status DEFAULT (N'pending'),
        attempt_count INT NOT NULL CONSTRAINT DF_marking_ocr_pages_attempts DEFAULT (0),
        ocr_text NVARCHAR(MAX) NULL,
        error_message NVARCHAR(500) NULL,
        updated_at DATETIME2(3) NOT NULL CONSTRAINT DF_marking_ocr_pages_updated DEFAULT SYSUTCDATETIME(),
        CONSTRAINT PK_marking_ocr_pages PRIMARY KEY (job_id, page_index),
        CONSTRAINT CK_marking_ocr_pages_index CHECK (page_index >= 0 AND page_index < 30),
        CONSTRAINT CK_marking_ocr_pages_attempts CHECK (attempt_count BETWEEN 0 AND 3),
        CONSTRAINT CK_marking_ocr_pages_status CHECK (status IN (N'pending', N'processing', N'retry_needed', N'complete'))
    );
END;
GO
