import { Request, Response } from "express";
import { prisma } from "../config/prisma";
import { TaskPriority, TaskStatus, ProjectStatus } from "../types/enums";
import { AuthRequest } from "../middlewares/auth";
import {
  CreateProjectDto,
  UpdateProjectDto,
  AddProjectHeadingDto,
  AddProjectTaskDto,
  UpdateProjectTaskDto,
  DuplicateProjectDto,
} from "../dto/project.dto";
import { parsePageParams } from "../utils/pagination";

/** Deep relation tree matching the old QueryBuilder's leftJoinAndSelect chain:
 * assignees, files, headings -> tasks -> assignedUsers, headings -> subHeadings
 * -> tasks -> assignedUsers, and projectTasks -> assignedUsers. */
// Gantt-nested children (Task.parentTaskId, set via the Schedule tab's "add
// child task") — surfaced alongside every task list below so the Kanban
// drawer can show them too. Each child is also its own top-level row in
// whichever list it belongs to (this include is unfiltered), so this is
// just enough to render a summary list, not the full child record.
const CHILD_TASKS_INCLUDE = {
  childTasks: { select: { id: true, title: true, status: true, progress: true } },
} as const;

const PROJECT_INCLUDE = {
  assignees: { include: { user: true } },
  files: true,
  headings: {
    include: {
      tasks: {
        include: { assignedUsers: { include: { user: true } }, ...CHILD_TASKS_INCLUDE },
      },
      subHeadings: {
        include: {
          tasks: {
            include: { assignedUsers: { include: { user: true } }, ...CHILD_TASKS_INCLUDE },
          },
        },
      },
    },
  },
  projectTasks: {
    include: {
      assignedUsers: { include: { user: true } },
      ...CHILD_TASKS_INCLUDE,
    },
  },
} as const;

/** Flattens a Prisma TaskAssignee join-row list back into the plain User[]
 * shape the frontend has always received for a task's assignedUsers. */
const shapeTaskAssignees = (task: any) => ({
  ...task,
  assignedUsers: Array.isArray(task.assignedUsers)
    ? task.assignedUsers.map((a: any) => a.user)
    : task.assignedUsers,
});

/** Flattens Prisma's ProjectAssignee join rows (and the same join rows nested
 * inside every task in the heading/subHeading/projectTasks trees) back into
 * the plain shape the frontend has always received. */
const shapeProject = (project: any) => ({
  ...project,
  assignees: Array.isArray(project.assignees)
    ? project.assignees.map((a: any) => a.user)
    : project.assignees,
  headings: Array.isArray(project.headings)
    ? project.headings.map((h: any) => ({
        ...h,
        tasks: Array.isArray(h.tasks) ? h.tasks.map(shapeTaskAssignees) : h.tasks,
        subHeadings: Array.isArray(h.subHeadings)
          ? h.subHeadings.map((sh: any) => ({
              ...sh,
              tasks: Array.isArray(sh.tasks) ? sh.tasks.map(shapeTaskAssignees) : sh.tasks,
            }))
          : h.subHeadings,
      }))
    : project.headings,
  projectTasks: Array.isArray(project.projectTasks)
    ? project.projectTasks.map(shapeTaskAssignees)
    : project.projectTasks,
});

const sanitizeAssignees = (project: any) => {
  if (project.assignees) {
    project.assignees = project.assignees.map((u: any) => {
      const { password, ...rest } = u;
      return rest;
    });
  }
};

export class ProjectController {
  static createProject = async (req: AuthRequest, res: Response) => {
    const {
      name,
      description,
      dueDate,
      status,
      priority,
      assigneeIds,
      contractDate,
      kickoffDate,
      estimatedTotalCost,
      sellingPrice,
    }: CreateProjectDto = req.body;

    if (!name) {
      return res.status(400).json({ message: "Project name is required" });
    }

    try {
      const user = req.user!;

      // Only admins or super admins can create projects
      if (user.role !== "admin" && user.role !== "super_admin") {
        return res
          .status(403)
          .json({ message: "Not authorized to create projects" });
      }

      let assignees: Awaited<ReturnType<typeof prisma.user.findMany>> = [];
      if (assigneeIds && Array.isArray(assigneeIds) && assigneeIds.length > 0) {
        assignees = await prisma.user.findMany({ where: { id: { in: assigneeIds } } });
      }

      const organization = req.organization!;

      const newProjectRow = await prisma.project.create({
        data: {
          name,
          ...(description !== undefined ? { description } : {}),
          status:
            status && Object.values(ProjectStatus).includes(status as ProjectStatus)
              ? status
              : ProjectStatus.PENDING,
          priority:
            priority && Object.values(TaskPriority).includes(priority as TaskPriority)
              ? priority
              : TaskPriority.MEDIUM,
          organizationId: organization.id,
          ...(dueDate ? { dueDate: new Date(dueDate) } : {}),
          ...(contractDate ? { contractDate: new Date(contractDate) } : {}),
          ...(kickoffDate ? { kickoffDate: new Date(kickoffDate) } : {}),
          ...(estimatedTotalCost !== undefined ? { estimatedTotalCost } : {}),
          ...(sellingPrice !== undefined ? { sellingPrice } : {}),
          assignees: {
            create: assignees.map((u) => ({ userId: u.id })),
          },
        },
      });

      const project: any = { ...newProjectRow, assignees, organization };

      return res.status(201).json({ message: "Project created", project });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ message: "Internal server error" });
    }
  };

  /** Paginated only when `page`/`pageSize` are explicitly passed (used by the Projects list page) — otherwise
   * returns the full array as before, since several other pages (dropdowns/lookups) rely on getting every project. */
  static getAllProjects = async (req: AuthRequest, res: Response) => {
    try {
      const organization = req.organization!; // Assert not undefined (set by middleware)
      const user = req.user!;
      const paginated = req.query.page !== undefined || req.query.pageSize !== undefined;

      const search = typeof req.query.search === "string" ? req.query.search.trim() : "";
      const status = typeof req.query.status === "string" ? req.query.status : "";

      const where: any =
        user.role === "admin" || user.role === "super_admin"
          ? { organizationId: organization.id }
          : { organizationId: organization.id, assignees: { some: { userId: user.id } } };
      if (paginated && search) {
        where.OR = [
          { name: { contains: search, mode: "insensitive" } },
          { description: { contains: search, mode: "insensitive" } },
        ];
      }
      if (paginated && status && status !== "all") {
        // Supports a comma-separated list (e.g. "in_progress,pending") so the frontend's default
        // "Active & Pending" filter can match more than one status in a single query.
        const statuses = status.split(",").map((s) => s.trim()).filter(Boolean);
        if (statuses.length > 1) where.status = { in: statuses };
        else if (statuses.length === 1) where.status = statuses[0];
      }

      if (!paginated) {
        const projects = await prisma.project.findMany({ where, include: PROJECT_INCLUDE, orderBy: { createdAt: "desc" } });
        return res.status(200).json(projects.map(shapeProject));
      }

      const { page, pageSize, skip, take } = parsePageParams(req);
      const [projects, total] = await Promise.all([
        prisma.project.findMany({ where, include: PROJECT_INCLUDE, orderBy: { createdAt: "desc" }, skip, take }),
        prisma.project.count({ where }),
      ]);

      return res.status(200).json({ data: projects.map(shapeProject), total, page, pageSize });
    } catch (error) {
      console.error("[ProjectController.getAllProjects] Error:", error);
      console.error(error);
      return res.status(500).json({ message: "Internal server error" });
    }
  };

  static getProjectById = async (req: AuthRequest, res: Response) => {
    const { id } = req.params;
    const user = req.user!;
    const organization = req.organization!;
    try {
      let projectRow;

      if (user.role === "admin" || user.role === "super_admin") {
        projectRow = await prisma.project.findFirst({
          where: {
            id: parseInt(id as string),
            organizationId: organization.id,
          },
          include: PROJECT_INCLUDE,
        });
      } else {
        // Check that the user is assigned to the project
        projectRow = await prisma.project.findFirst({
          where: {
            id: parseInt(id as string),
            organizationId: organization.id,
            assignees: { some: { userId: user.id } },
          },
          include: PROJECT_INCLUDE,
        });
      }

      if (!projectRow) {
        return res.status(404).json({ message: "Project not found" });
      }

      const project = shapeProject(projectRow);

      sanitizeAssignees(project);

      return res.status(200).json(project);
    } catch (error) {
      console.error("[ProjectController.getProjectById] Error:", error);
      console.error(error);
      return res.status(500).json({ message: "Internal server error" });
    }
  };

  static addProjectHeading = async (req: AuthRequest, res: Response) => {
    const { projectId } = req.params;
    const { name, parentHeadingId }: AddProjectHeadingDto = req.body;

    if (!name) {
      return res.status(400).json({ message: "Heading name is required" });
    }

    try {
      const user = req.user!;

      // Only admins or super admins can add headings
      if (user.role !== "admin" && user.role !== "super_admin") {
        return res
          .status(403)
          .json({ message: "Not authorized to add project headings" });
      }

      const project = await prisma.project.findFirst({
        where: {
          id: parseInt(projectId as string),
          organizationId: req.organization!.id,
        },
      });
      if (!project) {
        return res.status(404).json({ message: "Project not found" });
      }

      let parentHeading;
      if (parentHeadingId) {
        parentHeading = await prisma.projectHeading.findFirst({
          where: { id: parseInt(parentHeadingId as string) },
        });
      }

      const headingRow = await prisma.projectHeading.create({
        data: {
          name,
          projectId: project.id,
          ...(parentHeading ? { parentHeadingId: parentHeading.id } : {}),
        },
      });

      const heading: any = { ...headingRow, project };
      if (parentHeading) {
        heading.parentHeading = parentHeading;
      }

      return res.status(201).json({ message: "Heading added", heading });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ message: "Internal server error" });
    }
  };

  static addProjectTask = async (req: AuthRequest, res: Response) => {
    const { projectId } = req.params;
    const {
      description,
      dueDate,
      headingId,
      title,
      priority,
      assignedUserIds,
      status,
    }: AddProjectTaskDto = req.body;

    if (!description || !dueDate || !title) {
      return res
        .status(400)
        .json({ message: "Task title, description and dueDate are required" });
    }

    try {
      const user = req.user!;

      // Only admins or super admins can add project tasks
      if (user.role !== "admin" && user.role !== "super_admin") {
        return res
          .status(403)
          .json({ message: "Not authorized to add project tasks" });
      }

      const project = await prisma.project.findFirst({
        where: {
          id: parseInt(projectId as string),
          organizationId: req.organization!.id,
        },
      });
      if (!project) {
        return res.status(404).json({ message: "Project not found" });
      }

      let heading;
      if (headingId) {
        heading = await prisma.projectHeading.findFirst({
          where: { id: parseInt(headingId as string) },
        });
      }

      let assignedUsers: Awaited<ReturnType<typeof prisma.user.findMany>> = [];
      if (assignedUserIds && Array.isArray(assignedUserIds)) {
        // Any organization member can be assigned by anyone else in the
        // organization — assignment is no longer scoped by the hierarchy tree.
        const memberIds = new Set(
          (
            await prisma.organizationMembership.findMany({
              where: { organizationId: req.organization!.id },
              select: { userId: true },
            })
          ).map((m) => m.userId),
        );
        const invalidIds = assignedUserIds.filter((uid) => !memberIds.has(uid));
        if (invalidIds.length > 0) {
          return res.status(403).json({
            message: "You can only assign a task to members of this organization",
          });
        }
        assignedUsers = await prisma.user.findMany({
          where: { id: { in: assignedUserIds } },
        });
      }

      const organization = req.organization!;

      const newTaskRow = await prisma.task.create({
        data: {
          title,
          description,
          dueDate: new Date(dueDate),
          priority: (priority || TaskPriority.MEDIUM) as TaskPriority,
          projectId: project.id,
          projectName: project.name,
          status: (status || TaskStatus.PENDING) as TaskStatus,
          progress: 0,
          organizationId: organization.id,
          ...(heading ? { projectHeadingId: heading.id } : {}),
          assignedUsers: {
            create: assignedUsers.map((u) => ({ userId: u.id })),
          },
        },
      });

      const task: any = { ...newTaskRow, project, assignedUsers };
      if (heading) {
        task.projectHeading = heading;
      }

      return res.status(201).json({ message: "Task added", task });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ message: "Internal server error" });
    }
  };

  static updateProjectTask = async (req: Request, res: Response) => {
    const { taskId } = req.params;
    const { description, dueDate, progress, status, priority, title }: UpdateProjectTaskDto =
      req.body;

    try {
      const existing = await prisma.task.findUnique({
        where: { id: parseInt(taskId as string) },
      });

      if (!existing) {
        return res.status(404).json({ message: "Task not found" });
      }

      const data: any = {};
      if (title !== undefined) data.title = title;
      if (description !== undefined) data.description = description;
      if (dueDate !== undefined) data.dueDate = new Date(dueDate);
      if (progress !== undefined) data.progress = progress;
      if (status !== undefined) data.status = status as TaskStatus;
      if (priority !== undefined) data.priority = priority as TaskPriority;

      const task = await prisma.task.update({ where: { id: existing.id }, data });
      return res.status(200).json({ message: "Task updated", task });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ message: "Internal server error" });
    }
  };

  static deleteProjectTask = async (req: Request, res: Response) => {
    const { taskId } = req.params;

    try {
      const task = await prisma.task.findUnique({
        where: { id: parseInt(taskId as string) },
      });

      if (!task) {
        return res.status(404).json({ message: "Task not found" });
      }

      await prisma.task.delete({ where: { id: task.id } });
      return res.status(200).json({ message: "Task deleted" });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ message: "Internal server error" });
    }
  };

  static updateProject = async (req: AuthRequest, res: Response) => {
    const { id } = req.params;
    const {
      name,
      description,
      dueDate,
      status,
      priority,
      assigneeIds,
      contractDate,
      kickoffDate,
      estimatedTotalCost,
      sellingPrice,
    }: UpdateProjectDto = req.body;
    try {
      const user = req.user!;

      // Only admins or super admins can update projects
      if (user.role !== "admin" && user.role !== "super_admin") {
        return res
          .status(403)
          .json({ message: "Not authorized to update projects" });
      }

      const existing = await prisma.project.findFirst({
        where: {
          id: parseInt(id as string),
          organizationId: req.organization!.id,
        },
        include: { assignees: { include: { user: true } } },
      });

      if (!existing) {
        return res.status(404).json({ message: "Project not found" });
      }

      const data: any = {};
      if (name) data.name = name;
      if (description !== undefined) data.description = description;
      // Omitted (undefined) leaves it untouched; an empty value/null clears it.
      if (dueDate !== undefined) {
        data.dueDate = dueDate ? new Date(dueDate) : null;
      }
      if (status && Object.values(ProjectStatus).includes(status as ProjectStatus)) {
        data.status = status as ProjectStatus;
      }
      if (priority && Object.values(TaskPriority).includes(priority as TaskPriority)) {
        data.priority = priority as TaskPriority;
      }

      let assignees = existing.assignees.map((a) => a.user);
      if (assigneeIds && Array.isArray(assigneeIds)) {
        assignees = await prisma.user.findMany({ where: { id: { in: assigneeIds } } });
        data.assignees = {
          deleteMany: {},
          create: assigneeIds.map((userId) => ({ userId })),
        };
      }
      if (contractDate !== undefined) {
        // null (not undefined) is required here so Prisma actually issues
        // `SET "contractDate" = NULL` — an omitted property leaves the old value in place.
        data.contractDate = contractDate ? new Date(contractDate) : null;
      }
      if (kickoffDate !== undefined) {
        data.kickoffDate = kickoffDate ? new Date(kickoffDate) : null;
      }
      if (estimatedTotalCost !== undefined) {
        data.estimatedTotalCost = estimatedTotalCost === null ? null : estimatedTotalCost;
      }
      if (sellingPrice !== undefined) {
        data.sellingPrice = sellingPrice === null ? null : sellingPrice;
      }

      const updatedRow = await prisma.project.update({ where: { id: existing.id }, data });
      const project: any = { ...updatedRow, assignees };

      return res.status(200).json({ message: "Project updated", project });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ message: "Internal server error" });
    }
  };

  static deleteProject = async (req: AuthRequest, res: Response) => {
    const { id } = req.params;
    try {
      const user = req.user!;

      // Only admins or super admins can delete projects
      if (user.role !== "admin" && user.role !== "super_admin") {
        return res
          .status(403)
          .json({ message: "Not authorized to delete projects" });
      }

      const project = await prisma.project.findFirst({
        where: {
          id: parseInt(id as string),
          organizationId: req.organization!.id,
        },
      });

      if (!project) {
        return res.status(404).json({ message: "Project not found" });
      }

      await prisma.project.delete({ where: { id: project.id } });
      return res.status(200).json({ message: "Project deleted successfully" });
    } catch (error) {
      console.error(error);
      return res.status(500).json({ message: "Internal server error" });
    }
  };

  /**
   * POST /projects/:id/duplicate — copies a project into a new one in the same organization, as a fresh start:
   * the project's details (status back to pending) and, if asked, its team, its tasks (headings, subtasks,
   * task assignees and dependency links; all reset to not started) and its Schedule (Gantt rows and links;
   * progress and baseline cleared). Documents, comments, attachments and the project's procurement, inventory,
   * finance and report records belong to the original's real work and are not copied.
   */
  static duplicateProject = async (req: AuthRequest, res: Response) => {
    const { name, includeTeam = true, includeTasks = true, includeSchedule = true }: DuplicateProjectDto = req.body ?? {};
    try {
      const user = req.user!;
      if (user.role !== "admin" && user.role !== "super_admin") {
        return res.status(403).json({ message: "Not authorized to create projects" });
      }
      const organizationId = req.organization!.id;
      const source = await prisma.project.findFirst({
        where: { id: parseInt(req.params.id as string), organizationId },
        include: { assignees: true },
      });
      if (!source) return res.status(404).json({ message: "Project not found" });

      const newName = (typeof name === "string" && name.trim()) || `${source.name} (copy)`;

      const created = await prisma.$transaction(
        async (tx) => {
          const project = await tx.project.create({
            data: {
              name: newName,
              description: source.description,
              status: ProjectStatus.PENDING,
              priority: source.priority,
              organizationId,
              dueDate: source.dueDate,
              contractDate: source.contractDate,
              kickoffDate: source.kickoffDate,
              estimatedTotalCost: source.estimatedTotalCost,
              sellingPrice: source.sellingPrice,
              ...(includeTeam ? { assignees: { create: source.assignees.map((a) => ({ userId: a.userId })) } } : {}),
            },
          });

          if (includeTasks) {
            // Headings: create all, then restore the parent/child nesting with the new ids.
            const headings = await tx.projectHeading.findMany({ where: { projectId: source.id }, orderBy: { id: "asc" } });
            const headingId = new Map<number, number>();
            for (const h of headings) {
              const copy = await tx.projectHeading.create({ data: { name: h.name, projectId: project.id, organizationId } });
              headingId.set(h.id, copy.id);
            }
            for (const h of headings) {
              if (h.parentHeadingId != null && headingId.has(h.parentHeadingId)) {
                await tx.projectHeading.update({ where: { id: headingId.get(h.id)! }, data: { parentHeadingId: headingId.get(h.parentHeadingId)! } });
              }
            }

            const tasks = await tx.task.findMany({
              where: {
                OR: [{ projectId: source.id }, ...(headings.length ? [{ projectHeadingId: { in: headings.map((h) => h.id) } }] : [])],
              },
              include: { assignedUsers: true },
              orderBy: { id: "asc" },
            });
            const taskId = new Map<number, number>();
            for (const t of tasks) {
              const copy = await tx.task.create({
                data: {
                  title: t.title,
                  description: t.description,
                  dueDate: t.dueDate,
                  priority: t.priority,
                  status: TaskStatus.PENDING,
                  progress: 0,
                  projectId: project.id,
                  projectName: newName,
                  ...(t.projectHeadingId != null && headingId.has(t.projectHeadingId) ? { projectHeadingId: headingId.get(t.projectHeadingId)! } : {}),
                  createdById: user.id,
                  organizationId,
                  startDate: t.startDate,
                  duration: t.duration,
                  orderIndex: t.orderIndex,
                  assignedUsers: { create: t.assignedUsers.map((a) => ({ userId: a.userId })) },
                },
              });
              taskId.set(t.id, copy.id);
            }
            for (const t of tasks) {
              if (t.parentTaskId != null && taskId.has(t.parentTaskId)) {
                await tx.task.update({ where: { id: taskId.get(t.id)! }, data: { parentTaskId: taskId.get(t.parentTaskId)! } });
              }
            }

            const links = await tx.taskLink.findMany({ where: { projectId: source.id } });
            const linkRows = links
              .filter((l) => taskId.has(l.predecessorTaskId) && taskId.has(l.successorTaskId))
              .map((l) => ({
                projectId: project.id,
                predecessorTaskId: taskId.get(l.predecessorTaskId)!,
                successorTaskId: taskId.get(l.successorTaskId)!,
                type: l.type,
                lagDays: l.lagDays,
              }));
            if (linkRows.length) await tx.taskLink.createMany({ data: linkRows });

            // Subtasks (a tree under each task): same two-step create, then re-parent.
            const subTasks = taskId.size
              ? await tx.subTask.findMany({ where: { taskId: { in: [...taskId.keys()] } }, orderBy: { id: "asc" } })
              : [];
            const subTaskId = new Map<number, number>();
            for (const st of subTasks) {
              const copy = await tx.subTask.create({
                data: { title: st.title, taskId: taskId.get(st.taskId!)!, progress: 0, estimatedDays: st.estimatedDays },
              });
              subTaskId.set(st.id, copy.id);
            }
            for (const st of subTasks) {
              if (st.parentId != null && subTaskId.has(st.parentId)) {
                await tx.subTask.update({ where: { id: subTaskId.get(st.id)! }, data: { parentId: subTaskId.get(st.parentId)! } });
              }
            }
          }

          if (includeSchedule) {
            // Schedule rows keep their own string ids (unique within a project), so parent/predecessor references
            // carry over as-is; only the database ids used by the dependency links need mapping.
            const rows = await tx.scheduleTask.findMany({ where: { projectId: source.id }, orderBy: { id: "asc" } });
            const rowId = new Map<number, number>();
            for (const r of rows) {
              const copy = await tx.scheduleTask.create({
                data: {
                  projectId: project.id,
                  taskId: r.taskId,
                  taskName: r.taskName,
                  duration: r.duration,
                  startDate: r.startDate,
                  parentId: r.parentId,
                  predecessorId: r.predecessorId,
                  orderIndex: r.orderIndex,
                  progress: 0,
                  status: TaskStatus.PENDING,
                  notes: r.notes,
                },
              });
              rowId.set(r.id, copy.id);
            }
            const links = await tx.scheduleTaskLink.findMany({ where: { projectId: source.id } });
            const linkRows = links
              .filter((l) => rowId.has(l.predecessorId) && rowId.has(l.successorId))
              .map((l) => ({ projectId: project.id, predecessorId: rowId.get(l.predecessorId)!, successorId: rowId.get(l.successorId)!, type: l.type, lagDays: l.lagDays }));
            if (linkRows.length) await tx.scheduleTaskLink.createMany({ data: linkRows });
          }

          return project;
        },
        { timeout: 120_000, maxWait: 10_000 },
      );

      return res.status(201).json({ message: "Project duplicated", project: created });
    } catch (error) {
      console.error("Duplicate project error:", error);
      return res.status(500).json({ message: "Internal server error" });
    }
  };
}
