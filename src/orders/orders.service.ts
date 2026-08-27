import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ServiceUnavailableException,
  Inject,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { Cache } from 'cache-manager';
import { Order, OrderStatus } from './order.entity';
import { OrderItem } from './order-item.entity';
import { CreateOrderDto } from './dto/create-order.dto';
import { User } from '../users/user.entity';
import { Product } from '../products/product.entity';

const paymentService = {
  // Simulated external payment gateway; the parameters mirror the real API.

  async processPayment(
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    _orderId: number,
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    _amount: number,
  ): Promise<{ success: boolean; transactionId: string }> {
    await new Promise((resolve) => setTimeout(resolve, 100));

    if (Math.random() < 0.1) {
      throw new Error('Payment service unavailable');
    }

    return { success: true, transactionId: `TXN-${Date.now()}` };
  },
};

// Fix: retries were previously unbounded in practice (1000 attempts, no
// backoff), which made failing payment requests hang for minutes.
const MAX_PAYMENT_RETRIES = 3;
const PAYMENT_RETRY_BASE_DELAY_MS = 100;

@Injectable()
export class OrdersService {
  constructor(
    @InjectRepository(Order)
    private ordersRepository: Repository<Order>,
    @InjectRepository(OrderItem)
    private orderItemsRepository: Repository<OrderItem>,
    private dataSource: DataSource,
    @Inject(CACHE_MANAGER)
    private cacheManager: Cache,
  ) {}

  async findAll(): Promise<Order[]> {
    return this.ordersRepository.find({
      relations: ['user', 'items', 'items.product'],
    });
  }

  async findOne(id: number): Promise<Order> {
    const order = await this.ordersRepository.findOne({
      where: { id },
      relations: ['user', 'items', 'items.product'],
    });
    if (!order) {
      throw new NotFoundException(`Order #${id} not found`);
    }
    return order;
  }

  async findByUser(userId: number): Promise<Order[]> {
    return this.ordersRepository.find({
      where: { userId },
      relations: ['items', 'items.product'],
    });
  }

  async create(createOrderDto: CreateOrderDto): Promise<Order> {
    // Fix: order creation is now a single database transaction. Previously the
    // order row was committed before its items, so a failure partway through
    // (e.g. insufficient stock on the second item) left a committed order with
    // missing items, a total of 0, and stock already decremented.
    const orderId = await this.dataSource.transaction(async (manager) => {
      // Fix: validate the user against the database, not a 60s-old cache entry.
      const user = await manager.findOne(User, {
        where: { id: createOrderDto.userId },
      });
      if (!user) {
        throw new NotFoundException(`User #${createOrderDto.userId} not found`);
      }

      const order = manager.create(Order, {
        userId: user.id,
        status: OrderStatus.PENDING,
      });
      const savedOrder = await manager.save(order);

      let total = 0;
      for (const itemDto of createOrderDto.items) {
        const product = await manager.findOne(Product, {
          where: { id: itemDto.productId },
        });
        if (!product) {
          throw new NotFoundException(
            `Product #${itemDto.productId} not found`,
          );
        }

        // Fix: atomic, guarded decrement (previously an unawaited, non-atomic
        // read-modify-write that raced concurrent orders and could oversell).
        const result = await manager
          .createQueryBuilder()
          .update(Product)
          .set({ stock: () => 'stock - :quantity' })
          .where('id = :id AND stock >= :quantity', {
            id: product.id,
            quantity: itemDto.quantity,
          })
          .execute();
        if (!result.affected) {
          throw new BadRequestException(`Not enough stock for ${product.name}`);
        }

        const orderItem = manager.create(OrderItem, {
          orderId: savedOrder.id,
          productId: product.id,
          quantity: itemDto.quantity,
          price: product.price,
        });
        await manager.save(orderItem);
        total += Number(product.price) * itemDto.quantity;
      }

      savedOrder.total = total;
      await manager.save(savedOrder);
      return savedOrder.id;
    });

    return this.findOne(orderId);
  }

  async updateStatus(id: number, status: OrderStatus): Promise<Order> {
    // Fix: reject unknown status values with a clear message instead of
    // failing deeper down with an opaque database error.
    if (!Object.values(OrderStatus).includes(status)) {
      throw new BadRequestException(
        `Invalid order status '${status}'. Valid values: ${Object.values(OrderStatus).join(', ')}`,
      );
    }
    const order = await this.findOne(id);
    order.status = status;
    return this.ordersRepository.save(order);
  }

  async processPayment(
    orderId: number,
  ): Promise<{ success: boolean; transactionId: string }> {
    const order = await this.findOne(orderId);

    // Fix: guard against re-paying confirmed/shipped orders or paying
    // cancelled ones.
    if (order.status !== OrderStatus.PENDING) {
      throw new BadRequestException(
        `Order #${orderId} cannot be paid: status is '${order.status}' (only pending orders can be paid)`,
      );
    }

    let lastError: Error | undefined;
    for (let attempt = 1; attempt <= MAX_PAYMENT_RETRIES; attempt++) {
      try {
        const result = await paymentService.processPayment(
          orderId,
          Number(order.total),
        );

        if (result.success) {
          order.status = OrderStatus.CONFIRMED;
          await this.ordersRepository.save(order);
          return result;
        }
        // Fix: a non-success result previously retried in a tight loop and
        // could end with `throw undefined`.
        lastError = new Error('Payment was declined by the payment service');
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
      }

      if (attempt < MAX_PAYMENT_RETRIES) {
        // Exponential backoff between attempts.
        await new Promise((resolve) =>
          setTimeout(resolve, PAYMENT_RETRY_BASE_DELAY_MS * 2 ** (attempt - 1)),
        );
      }
    }

    // Fix: surface a meaningful 503 instead of rethrowing a raw Error as an
    // anonymous 500 "Internal server error".
    throw new ServiceUnavailableException(
      `Payment for order #${orderId} failed after ${MAX_PAYMENT_RETRIES} attempts: ${lastError?.message ?? 'unknown error'}`,
    );
  }

  async cancel(id: number): Promise<Order> {
    // Fix: cancellation now runs in a transaction with an atomic status flip,
    // so concurrent cancels cannot restore stock twice, and stock restoration
    // uses atomic increments instead of read-modify-write.
    await this.dataSource.transaction(async (manager) => {
      const result = await manager
        .createQueryBuilder()
        .update(Order)
        .set({ status: OrderStatus.CANCELLED })
        .where('id = :id AND status = :status', {
          id,
          status: OrderStatus.PENDING,
        })
        .execute();

      if (!result.affected) {
        const exists = await manager.findOne(Order, {
          where: { id },
          loadEagerRelations: false,
        });
        if (!exists) {
          throw new NotFoundException(`Order #${id} not found`);
        }
        throw new BadRequestException('Only pending orders can be cancelled');
      }

      const items = await manager.find(OrderItem, {
        where: { orderId: id },
        loadEagerRelations: false,
      });
      for (const item of items) {
        await manager
          .createQueryBuilder()
          .update(Product)
          .set({ stock: () => 'stock + :quantity' })
          .where('id = :id', { id: item.productId, quantity: item.quantity })
          .execute();
      }
    });

    return this.findOne(id);
  }

  async getOrderWithFullDetails(id: number): Promise<Order> {
    const order = await this.ordersRepository.findOne({
      where: { id },
      relations: ['user', 'items', 'items.product', 'items.product.category'],
    });

    if (!order) {
      throw new NotFoundException(`Order #${id} not found`);
    }

    // Fix: this method previously built a circular reference
    // (user.latestOrder -> order) and then JSON.stringify'd it, throwing
    // "Converting circular structure to JSON" on every request.
    return order;
  }
}
