import { Injectable, NotFoundException, Inject } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { Cache } from 'cache-manager';
import { Product } from './product.entity';
import { Category } from './category.entity';
import { CreateProductDto, CreateCategoryDto } from './dto/create-product.dto';

export interface CategoryAncestorNode {
  id: number;
  name: string;
  parent?: CategoryAncestorNode;
}

export interface CategoryTreeNode {
  id: number;
  name: string;
  children: CategoryTreeNode[];
  cycle?: boolean;
  parent?: CategoryAncestorNode;
}

const SEARCH_CACHE_VERSION_KEY = 'product-search:version';
// Keep the version key alive far longer than any cached search result.
const SEARCH_CACHE_VERSION_TTL_MS = 24 * 60 * 60 * 1000;
const SEARCH_CACHE_TTL_MS = 60000;

@Injectable()
export class ProductsService {
  constructor(
    @InjectRepository(Product)
    private productsRepository: Repository<Product>,
    @InjectRepository(Category)
    private categoriesRepository: Repository<Category>,
    @Inject(CACHE_MANAGER)
    private cacheManager: Cache,
  ) {}

  async findAll(): Promise<Product[]> {
    return this.productsRepository.find({ relations: ['category'] });
  }

  async findOne(id: number): Promise<Product> {
    const product = await this.productsRepository.findOne({
      where: { id },
      relations: ['category'],
    });
    if (!product) {
      throw new NotFoundException(`Product #${id} not found`);
    }
    return product;
  }

  async create(createProductDto: CreateProductDto): Promise<Product> {
    // Fix: validate the category reference up front instead of failing later
    // with an opaque foreign-key error.
    if (createProductDto.categoryId != null) {
      const category = await this.categoriesRepository.findOne({
        where: { id: createProductDto.categoryId },
      });
      if (!category) {
        throw new NotFoundException(
          `Category #${createProductDto.categoryId} not found`,
        );
      }
    }
    const product = this.productsRepository.create(createProductDto);
    const saved = await this.productsRepository.save(product);
    // Fix: invalidate search results when the catalog changes.
    await this.invalidateSearchCache();
    return saved;
  }

  async updateStock(id: number, quantity: number): Promise<Product> {
    // Fix: single atomic UPDATE instead of read-modify-write.
    const result = await this.productsRepository
      .createQueryBuilder()
      .update(Product)
      .set({ stock: quantity })
      .where('id = :id', { id })
      .execute();
    if (!result.affected) {
      throw new NotFoundException(`Product #${id} not found`);
    }
    await this.invalidateSearchCache();
    return this.findOne(id);
  }

  async remove(id: number): Promise<void> {
    const product = await this.findOne(id);
    await this.productsRepository.remove(product);
    // Fix: invalidate search results when the catalog changes.
    await this.invalidateSearchCache();
  }

  async searchProducts(query: string): Promise<Product[]> {
    const normalized = query.trim().toLowerCase();
    // Fix: the cache key previously ignored the query entirely, so the first
    // search's results were returned for every query for 60s. The key now
    // includes the query and a version that is bumped on catalog writes.
    const version =
      (await this.cacheManager.get<number>(SEARCH_CACHE_VERSION_KEY)) ?? 1;
    const cacheKey = `product-search:v${version}:${normalized}`;
    const cached = await this.cacheManager.get<Product[]>(cacheKey);
    if (cached != null) {
      return cached;
    }

    // Fix: filter in SQL instead of loading the entire products table into memory.
    const escaped = normalized.replace(/[\\%_]/g, '\\$&');
    const results = await this.productsRepository
      .createQueryBuilder('product')
      .leftJoinAndSelect('product.category', 'category')
      .where(
        "LOWER(product.name) LIKE :q ESCAPE '\\' OR LOWER(product.description) LIKE :q ESCAPE '\\'",
        { q: `%${escaped}%` },
      )
      .getMany();

    await this.cacheManager.set(cacheKey, results, SEARCH_CACHE_TTL_MS);
    return results;
  }

  private async invalidateSearchCache(): Promise<void> {
    const version =
      (await this.cacheManager.get<number>(SEARCH_CACHE_VERSION_KEY)) ?? 1;
    await this.cacheManager.set(
      SEARCH_CACHE_VERSION_KEY,
      version + 1,
      SEARCH_CACHE_VERSION_TTL_MS,
    );
  }

  async findAllCategories(): Promise<Category[]> {
    return this.categoriesRepository.find({
      relations: ['parent', 'children'],
    });
  }

  async findCategory(id: number): Promise<Category> {
    const category = await this.categoriesRepository.findOne({
      where: { id },
      relations: ['parent', 'children', 'products'],
    });
    if (!category) {
      throw new NotFoundException(`Category #${id} not found`);
    }
    return category;
  }

  async createCategory(dto: CreateCategoryDto): Promise<Category> {
    // Fix: validate the parent reference up front instead of failing later
    // with an opaque foreign-key error.
    if (dto.parentId != null) {
      const parent = await this.categoriesRepository.findOne({
        where: { id: dto.parentId },
      });
      if (!parent) {
        throw new NotFoundException(
          `Parent category #${dto.parentId} not found`,
        );
      }
    }
    const category = this.categoriesRepository.create(dto);
    return this.categoriesRepository.save(category);
  }

  async getCategoryTree(categoryId: number): Promise<CategoryTreeNode> {
    // Fix: the previous implementation recursed into relations that were only
    // loaded one level deep, crashing for any category with children, and had
    // no protection against cycles. The tree is now built by querying each
    // level explicitly, with a visited-set cycle guard.
    const root = await this.categoriesRepository.findOne({
      where: { id: categoryId },
    });
    if (!root) {
      throw new NotFoundException(`Category #${categoryId} not found`);
    }

    const tree = await this.buildCategoryTree(root, new Set<number>());
    const parentChain = await this.buildAncestorChain(
      root,
      new Set<number>([root.id]),
    );
    if (parentChain) {
      tree.parent = parentChain;
    }
    return tree;
  }

  private async buildCategoryTree(
    category: Category,
    visited: Set<number>,
  ): Promise<CategoryTreeNode> {
    if (visited.has(category.id)) {
      // A cycle in the hierarchy would otherwise recurse forever.
      return {
        id: category.id,
        name: category.name,
        children: [],
        cycle: true,
      };
    }
    visited.add(category.id);

    const children = await this.categoriesRepository.find({
      where: { parentId: category.id },
    });

    return {
      id: category.id,
      name: category.name,
      children: await Promise.all(
        children.map((child) => this.buildCategoryTree(child, visited)),
      ),
    };
  }

  private async buildAncestorChain(
    category: Category,
    visited: Set<number>,
  ): Promise<CategoryAncestorNode | undefined> {
    if (category.parentId == null || visited.has(category.parentId)) {
      return undefined;
    }
    visited.add(category.parentId);
    const parent = await this.categoriesRepository.findOne({
      where: { id: category.parentId },
    });
    if (!parent) {
      return undefined;
    }
    const node: CategoryAncestorNode = { id: parent.id, name: parent.name };
    const grandParent = await this.buildAncestorChain(parent, visited);
    if (grandParent) {
      node.parent = grandParent;
    }
    return node;
  }

  async processProductBatch(productIds: number[]): Promise<{
    success: boolean;
    processed: number;
    failed: number;
    errors: Array<{ productId: number; error: string }>;
  }> {
    // Fix: errors were previously swallowed with a bare console.log and the
    // endpoint always reported success. Failures are now reported per item.
    const errors: Array<{ productId: number; error: string }> = [];
    let processed = 0;

    for (const id of productIds) {
      try {
        const product = await this.findOne(id);
        product.updatedAt = new Date();
        await this.productsRepository.save(product);
        processed++;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`Error processing product #${id}: ${message}`);
        errors.push({ productId: id, error: message });
      }
    }

    return {
      success: errors.length === 0,
      processed,
      failed: errors.length,
      errors,
    };
  }
}
