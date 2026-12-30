import {
  ConflictException,
  Injectable,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';

import { CreateRoleDto } from './dto/create-role.dto';
import { UpdateRoleDto } from './dto/update-role.dto';
import { Role, RoleDocument } from './schemas/role.schema';

@Injectable()
export class RolesService implements OnModuleInit {
  constructor(
    @InjectModel(Role.name)
    private readonly roleModel: Model<RoleDocument>,
  ) {}

  async onModuleInit() {
    try {
      const exists = await this.roleModel.findOne({ name: 'SUB_ADMIN' }).lean();
      if (!exists) {
        await this.roleModel.create({
          name: 'SUB_ADMIN',
          displayName: 'Sub Admin',
          description:
            'Data Analyst & Data Operations (Notion Workspace, Drive Allocation, MIS Search, Dialer Logs, Analytics, Exports) without System Administration rights.',
          permissions: [
            'notion:manage',
            'drive:allocate',
            'mis:read',
            'mis:export',
            'dialer:read',
            'leads:read',
            'leads:export',
            'analytics:read',
          ],
          isActive: true,
        });
      }
    } catch {
      // Ignore if DB connection is not ready yet
    }
  }

  /**
   * Create Role
   */
  async create(createRoleDto: CreateRoleDto): Promise<Role> {
    const existingRole = await this.roleModel.findOne({
      name: createRoleDto.name.toUpperCase(),
    });

    if (existingRole) {
      throw new ConflictException('Role already exists');
    }

    const role = await this.roleModel.create({
      ...createRoleDto,
      name: createRoleDto.name.toUpperCase(),
    });

    return role;
  }

  /**
   * Get All Roles
   */
  async findAll(): Promise<Role[]> {
    return this.roleModel.find().sort({ createdAt: -1 }).exec();
  }

  /**
   * Get Role By Id
   */
  async findOne(id: string): Promise<Role> {
    const role = await this.roleModel.findById(id);

    if (!role) {
      throw new NotFoundException('Role not found');
    }

    return role;
  }

  /**
   * Update Role
   */
  async update(id: string, updateRoleDto: UpdateRoleDto): Promise<Role> {
    const role = await this.roleModel.findById(id);

    if (!role) {
      throw new NotFoundException('Role not found');
    }

    if (updateRoleDto.name) {
      const exists = await this.roleModel.findOne({
        name: updateRoleDto.name.toUpperCase(),
        _id: { $ne: id },
      });

      if (exists) {
        throw new ConflictException('Role already exists');
      }

      updateRoleDto.name = updateRoleDto.name.toUpperCase();
    }

    const updatedRole = await this.roleModel.findByIdAndUpdate(
      id,
      updateRoleDto,
      {
        new: true,
        runValidators: true,
      },
    );

    return updatedRole!;
  }

  /**
   * Delete Role
   */
  async remove(id: string): Promise<{ message: string }> {
    const role = await this.roleModel.findById(id);

    if (!role) {
      throw new NotFoundException('Role not found');
    }

    await this.roleModel.findByIdAndDelete(id);

    return {
      message: 'Role deleted successfully',
    };
  }
}
