// ImportController — POST /persons/bulk-import.
//
// Phase 1 takes a filesystem path (server-side). The operator stages the
// CSV onto the box, then POSTs the path + provider tag. Multipart upload
// over HTTP is a Phase 2 niceity once the admin UI is wired.

import { Body, Controller, HttpCode, HttpStatus, Post } from '@nestjs/common';

import { ImportService } from './import.service';

interface BulkImportBody {
  filePath: string;
  provider: string;
  source?: string;
}

@Controller('persons')
export class ImportController {
  constructor(private readonly service: ImportService) {}

  @Post('bulk-import')
  @HttpCode(HttpStatus.OK)
  bulkImport(@Body() body: BulkImportBody) {
    return this.service.bulkImport(body);
  }
}
