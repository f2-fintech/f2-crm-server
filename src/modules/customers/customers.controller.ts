import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Roles } from '../../common/decorators/roles.decorator';
import { RolesGuard } from '../../common/guards/roles.guard';

import { CustomersService } from './customers.service';
import { CreateCustomerDto } from './dto/create-customer.dto';
import { UpdateCustomerDto } from './dto/update-customer.dto';
import { CustomerQueryDto } from './dto/customer-query.dto';

@ApiTags('Customers')
@ApiBearerAuth()
@UseGuards(AuthGuard('jwt'), RolesGuard)
@Controller('customers')
export class CustomersController {
  constructor(private readonly customersService: CustomersService) {}

  @Post()
  @ApiOperation({ summary: 'Create Customer' })
  @ApiResponse({
    status: 201,
    description: 'Customer created successfully',
  })
  create(@Body() createCustomerDto: CreateCustomerDto) {
    return this.customersService.create(createCustomerDto);
  }

  @Get()
  @ApiOperation({
    summary: 'Get All Customers',
  })
  @ApiResponse({
    status: 200,
    description: 'Customers fetched successfully',
  })
  findAll(@Query() query: CustomerQueryDto) {
    return this.customersService.findAll(query);
  }

  @Get('dashboard/stats')
  getDashboardStats() {
    return this.customersService.getDashboardStats();
  }

  @Get('lead/:leadId')
  getCustomerByLeadId(@Param('leadId') leadId: string) {
    return this.customersService.getCustomerByLeadId(leadId);
  }

  @Get('application/:applicationId')
  getCustomerByApplicationId(@Param('applicationId') applicationId: string) {
    return this.customersService.getCustomerByApplicationId(applicationId);
  }

  @Get(':id')
  @ApiOperation({
    summary: 'Get Customer By Id',
  })
  @ApiResponse({
    status: 200,
    description: 'Customer fetched successfully',
  })
  findOne(@Param('id') id: string) {
    return this.customersService.findOne(id);
  }

  @Patch(':id')
  @ApiOperation({
    summary: 'Update Customer',
  })
  @ApiResponse({
    status: 200,
    description: 'Customer updated successfully',
  })
  update(
    @Param('id') id: string,
    @Body() updateCustomerDto: UpdateCustomerDto,
  ) {
    return this.customersService.update(id, updateCustomerDto);
  }

  @Delete(':id')
  @Roles('SUPER_ADMIN', 'ADMIN', 'MANAGER')
  @ApiOperation({
    summary: 'Delete Customer',
  })
  @ApiResponse({
    status: 200,
    description: 'Customer deleted successfully',
  })
  remove(@Param('id') id: string) {
    return this.customersService.remove(id);
  }

  @Patch(':id/restore')
  @Roles('SUPER_ADMIN', 'ADMIN', 'MANAGER')
  restoreCustomer(@Param('id') id: string) {
    return this.customersService.restoreCustomer(id);
  }

  @Delete(':id/permanent')
  @Roles('SUPER_ADMIN', 'ADMIN')
  permanentDelete(@Param('id') id: string) {
    return this.customersService.permanentDelete(id);
  }

  @Get(':id/oms-summary')
  @ApiOperation({
    summary: 'Get OMS Summary for Customer (Client 360)',
  })
  getOmsSummary(@Param('id') id: string) {
    return this.customersService.getOmsSummary(id);
  }
}
